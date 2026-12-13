import type { RouteLedger } from './capability-ledger.types.ts';

/**
 * Реестр возможностей агента панели (G4): КАЖДЫЙ маршрут сервера — метод и шаблон
 * адреса ровно как в Fastify — и что агенту с ним можно. Ключи сверяет с живой
 * сборкой приложения `capability-ledger.test.ts` в обе стороны: новый маршрут без
 * строки и строка без маршрута — красное. Исполнитель (`panel-agent-routes.ts`)
 * отказывает всему, чего здесь нет.
 *
 * - `action:a,b` — исполняют эти действия (и только они); строка без имени
 *   действия в `PANEL_ACTIONS` — красное.
 * - `human:<reason>` — агенту закрыт на любом шаге (D2). Переклассифицировать —
 *   только решением владельца: список закреплён в тесте.
 * - `internal:<kind>` — служебный (поток, обратный вызов, предпросмотр карточки,
 *   состояние окна); `internal:preview` можно звать и не-GET при сборке карточки.
 * - `foreign-cli` — настройки чужих CLI, отложено (D6).
 * - `gap:<lane>` — возможность интерфейса, которой у агента ещё нет.
 *
 * Дорожка, добавляя действие, меняет `gap:<lane>` (или дописывает имя в `action:`)
 * у КАЖДОГО маршрута, который действие исполняет или пишет после исполнения.
 * Чтения (GET) в карточке, подготовке и после исполнения строки не требуют,
 * если маршрут не `human:`.
 */
export const ROUTE_LEDGER: RouteLedger = {
  // analytics-routes.ts
  'GET /api/analytics': 'action:analytics_summary',
  'GET /api/analytics/live': 'action:analytics_live',
  'GET /api/analytics/pricing': 'action:read_model_pricing',
  // analytics-session-routes.ts
  'GET /api/analytics/sessions/:sessionId/where': 'action:session_where',
  'POST /api/analytics/sessions/:sessionId/stop': 'action:stop_session',
  // assistant-routes.ts
  'POST /api/assist': 'internal:assistant',
  'POST /api/assistant/run': 'internal:assistant',
  // backup-routes.ts
  'DELETE /api/backups/:name': 'action:delete_backup',
  'GET /api/backups': 'action:list_backups',
  'GET /api/backups/:name/preview': 'internal:preview',
  'POST /api/backups/:name/restore': 'action:restore_backup',
  'POST /api/backups/secret-passphrase': 'human:secret',
  // changelog-routes.ts
  'GET /api/changelog': 'gap:P3',
  'GET /api/changelog/assets/:id/:file': 'internal:media',
  'GET /api/panel-update': 'internal:ui-state',
  'POST /api/panel-update': 'human:code-write',
  // usage-limits-routes.ts — окна подписки для боковой панели, только чтение.
  'GET /api/usage-limits': 'internal:ui-state',
  // chat/artifact-routes.ts
  'DELETE /api/chat/:chatId/artifact': 'action:delete_chat_artifact',
  'GET /api/chat/:chatId/artifact': 'action:read_chat_artifact',
  'GET /api/chat/:chatId/artifacts': 'action:list_chat_artifacts',
  // chat/browse-routes.ts
  'GET /api/editors': 'action:list_editors',
  'GET /api/fs/list': 'action:browse_folders',
  'GET /api/fs/roots': 'action:browse_folders',
  'POST /api/projects/open-in-editor': 'action:open_project_in_editor',
  // chat/cascade-routes.ts
  'GET /api/chat/lowered-runs': 'action:list_lowered_runs',
  // «Что получил агент» (U8): кнопка карточки группы; агенту панели пока не нужна.
  'GET /api/chat/:chatId/received': 'gap:P3',
  // chat/cli-routes.ts
  'GET /api/chat/cli': 'action:cli_version',
  'POST /api/chat/cli/update': 'action:update_cli',
  // chat/handoff-routes.ts
  'GET /api/chat/handoff/request': 'action:request_chat_handoff',
  'GET /api/chat/handoff/state': 'action:read_chat_modes',
  'POST /api/chat/:id/restart': 'action:restart_chat_session',
  'POST /api/chat/handoff': 'action:continue_chat_handoff',
  'POST /api/chat/handoff/auto': 'action:restart_chat_session',
  // chat/inbox-routes.ts
  'GET /api/chat/inbox': 'action:list_waiting',
  // chat/deferred-routes.ts — список D-n агенту панели пока не нужен (он видит его в
  // сводке `GET /api/chat/inbox`), решает только человек.
  'GET /api/chat/deferred': 'gap:P3',
  'POST /api/chat/deferred/:id/decision': 'human:rights',
  // chat/run-routes.ts
  'GET /api/chat/:chatId/auto-mode': 'action:read_chat_modes',
  'GET /api/chat/:chatId/stream': 'internal:stream',
  'GET /api/chat/active': 'action:list_active_runs',
  'GET /api/chat/spend': 'action:read_chat_spend',
  // Книга чата ядра (этап 11, W3-17a) — окну: старая ссылка `/core/chat?id=<задача>` находит свой
  // разговор, шапка чата — каталог моделей CLI разговора. Агенту нечего с ними делать: задачу он
  // читает `core_task`, разговор — `read_chat`, его агентов — `core_agents` (W3-19).
  'GET /api/chat/core-task/:taskId': 'internal:ui-state',
  'GET /api/chat/core-cli/:chatId': 'internal:ui-state',
  'POST /api/chat/:chatId/auto-approve': 'human:rights',
  'POST /api/chat/:chatId/permission-decision': 'human:rights',
  'POST /api/chat/:chatId/stop': 'action:stop_chat_run',
  // Возврат хода в остывшую сессию перезаписывает всё её окно в кэш — решение
  // о деньгах человека, агенту панели закрыт (R5).
  'POST /api/chat/:chatId/keep-session': 'human:paid',
  'POST /api/chat/send':
    'action:start_chat,send_chat_message,restart_chat_session,request_chat_handoff',
  // global-layer-routes.ts (В5): чтение и сверка — пробел агента; запись в слой ~/.claude — человек.
  'GET /api/global-layer': 'gap:P3',
  'POST /api/global-layer/:id/compare': 'gap:P3',
  'POST /api/global-layer/:id/transfer': 'gap:P3',
  'GET /api/global-layer/:id/proposal': 'gap:P3',
  'POST /api/global-layer/:id/apply': 'human:code-write',
  // local-models-routes.ts: загрузки, нагрузка на видеокарту, удаление и подключение — человек.
  'GET /api/local-models': 'action:local_models_status',
  'GET /api/local-models/quants': 'gap:P3',
  'GET /api/local-models/activity': 'gap:P3',
  'POST /api/local-models/hardware/refresh': 'gap:P3',
  'PUT /api/local-models/kit': 'gap:P3',
  'PUT /api/local-models/keep-loaded': 'gap:P3',
  'PUT /api/local-models/keep-awake': 'gap:P3',
  'GET /api/local-models/mcp': 'gap:P3',
  'PUT /api/local-models/mcp': 'gap:P3',
  'POST /api/local-models/mcp/measure': 'gap:P3',
  'POST /api/local-models/jobs/:id/cancel': 'gap:P3',
  'POST /api/local-models/runtime/install': 'human:download',
  'POST /api/local-models/pull': 'human:download',
  'POST /api/local-models/qwen-code/install': 'human:download',
  'POST /api/local-models/server/start': 'human:consent',
  'POST /api/local-models/server/stop': 'human:consent',
  'POST /api/local-models/server/restart': 'human:consent',
  'DELETE /api/local-models/models/:tag': 'human:consent',
  'POST /api/local-models/bench': 'human:consent',
  'POST /api/local-models/connect': 'human:consent',
  'POST /api/local-models/disconnect': 'human:consent',
  'POST /api/local-models/toggle': 'human:consent',
  'PUT /api/local-models/device': 'human:consent',
  'PUT /api/local-models/claude': 'human:consent',
  'PUT /api/local-models/choice': 'human:consent',
  'POST /api/local-models/custom': 'human:download',
  // kit-routes.ts (В2): набор панели живёт в сторе панели, не в ~/.claude — чтение и правка копии «моё» пока пробел агента.
  'GET /api/kit': 'action:kit_status',
  'GET /api/kit/item': 'gap:P3',
  'PUT /api/kit/item': 'gap:P3',
  'DELETE /api/kit/item': 'gap:P3',
  'PUT /api/kit/item/enabled': 'gap:P3',
  'PUT /api/kit/conflict': 'gap:P3',
  'PUT /api/kit/mode': 'gap:P3',
  'POST /api/kit/global/import': 'gap:P3',
  // Единственная запись набора в ~/.claude — настоящая конфигурация человека.
  'POST /api/kit/global/export': 'human:code-write',
  // chat/transcript-routes.ts
  // Выгрузка разговора файлом — кнопка человека «Экспортировать» (D2, U5c).
  'GET /api/chat/:chatId/export': 'human:download',
  'GET /api/chat/:chatId/progress': 'action:read_chat',
  'GET /api/chat/search': 'action:search_chats',
  'GET /api/chats': 'action:list_chats',
  'GET /api/chats/:chatId/messages': 'action:read_chat',
  'GET /api/chats/:chatId/version': 'internal:ui-state',
  'GET /api/chats/projects': 'action:list_chat_projects',
  // Закрепление в списке — раскладка окна человека, как ширина дерева файлов.
  'PUT /api/chats/:chatId/pin': 'internal:ui-state',
  // chat/tree-routes.ts
  'GET /api/chat/:id/tree': 'action:read_chat,split_control',
  'GET /api/chat/awaiting': 'action:list_waiting',
  'POST /api/chat/:id/tree/pause': 'action:split_control',
  'POST /api/chat/:id/tree/resume': 'action:split_control',
  // compromise-routes.ts
  'GET /api/compromises': 'human:prompts',
  // config-preview-routes.ts
  'POST /api/config-preview': 'internal:preview',
  // config-routes.ts
  'DELETE /api/credentials': 'human:secret',
  'GET /api/account': 'action:read_account',
  'GET /api/credentials': 'action:read_claude_access',
  'GET /api/location': 'action:read_account',
  'GET /api/overview': 'action:overview',
  'GET /api/providers': 'action:list_providers',
  'GET /api/providers/detect': 'foreign-cli',
  'GET /api/settings': 'action:get_settings',
  'GET /api/settings/export': 'human:download',
  'GET /api/system': 'action:read_account',
  'PATCH /api/settings': 'action:update_settings,switch_provider,save_endpoint,delete_endpoint',
  'POST /api/credentials': 'human:secret',
  'POST /api/location': 'human:location',
  'POST /api/settings/import': 'human:settings-import',
  // dlp-routes.ts
  'DELETE /api/dlp/journal': 'action:clear_dlp_journal',
  'GET /api/dlp': 'action:get_dlp',
  'GET /api/dlp/journal': 'action:dlp_journal',
  'POST /api/dlp/preview': 'action:dlp_preview',
  'POST /api/dlp/start': 'action:toggle_dlp_proxy',
  'POST /api/dlp/stop': 'action:toggle_dlp_proxy',
  'PUT /api/dlp/rules': 'action:save_dlp_rules',
  // endpoint-routes.ts
  'DELETE /api/endpoints/:id/token': 'human:secret',
  'GET /api/endpoints': 'action:list_endpoints',
  'POST /api/endpoints/:id/apply': 'action:apply_endpoint',
  'POST /api/endpoints/:id/probe': 'action:probe_endpoint',
  'PUT /api/endpoints/:id/token': 'human:secret',
  // entity/env-routes.ts
  'DELETE /api/env': 'action:delete_env',
  'GET /api/env': 'action:list_env',
  'GET /api/env/reveal': 'human:secret',
  'POST /api/env': 'action:set_env',
  'POST /api/env/:key/move': 'action:move_env',
  // entity/hook-routes.ts
  'DELETE /api/hooks/:id': 'action:delete_hook',
  'GET /api/hooks': 'action:list_hooks',
  'POST /api/hooks': 'action:save_hook',
  'POST /api/hooks/:id/move': 'action:move_hook',
  'PUT /api/hooks/:id': 'action:save_hook',
  // entity/mcp-routes.ts
  'DELETE /api/mcp/:id': 'action:delete_mcp_server',
  'DELETE /api/mcp/:id/oauth': 'human:consent',
  'GET /api/mcp': 'action:list_mcp',
  'GET /api/mcp/oauth/callback': 'internal:callback',
  'POST /api/mcp': 'action:save_mcp_server',
  'POST /api/mcp/:id/health': 'action:check_mcp_health',
  'POST /api/mcp/:id/oauth/start': 'human:consent',
  'POST /api/mcp/:id/tools': 'action:list_mcp_tools',
  'PUT /api/mcp/:id': 'action:save_mcp_server',
  // entity/permission-routes.ts
  'DELETE /api/permissions/:id': 'action:remove_permission_rule',
  'GET /api/permissions': 'action:list_permissions',
  'POST /api/permissions': 'action:add_permission_rule',
  'POST /api/permissions/:id/move': 'action:move_permission',
  'PUT /api/permissions/:id': 'action:edit_permission_rule',
  // entity/rule-routes.ts
  'DELETE /api/rules/:id': 'action:delete_rule',
  'GET /api/claude-md': 'action:read_claude_md',
  'GET /api/rules': 'action:list_rules',
  'POST /api/rules': 'action:save_rule',
  'PUT /api/claude-md': 'action:save_claude_md',
  'PUT /api/rules/:id': 'action:save_rule',
  // entity/skill-routes.ts
  'DELETE /api/skills/:id': 'action:delete_skill',
  'GET /api/commands': 'action:list_commands',
  'GET /api/skills': 'action:list_skills',
  'POST /api/skills': 'action:save_skill',
  'POST /api/skills/:id/rename': 'action:rename_skill',
  'PUT /api/skills/:id': 'action:save_skill',
  // entity/toggle-routes.ts
  'POST /api/entities/:kind/:id/enabled':
    'action:toggle_rule,toggle_hook,toggle_skill,toggle_mcp_server,toggle_permission_rule',
  // env-transfer-routes.ts
  'GET /api/env-transfer/preview': 'action:env_transfer_preview',
  'POST /api/env-transfer/export': 'action:env_transfer_export',
  'POST /api/env-transfer/import/apply': 'human:upload',
  'POST /api/env-transfer/import/plan': 'human:upload',
  // events-routes.ts
  'GET /api/events': 'internal:stream',
  // format-check-routes.ts
  'GET /api/format-check': 'action:format_check',
  'POST /api/format-check/refresh': 'action:format_check',
  // legacy-groups-routes.ts — прежние группы только на чтение (этап 10)
  'GET /api/groups': 'action:list_groups',
  'GET /api/groups/legacy-runs': 'internal:ui-state',
  // history-routes.ts
  'GET /api/history': 'action:list_history',
  'GET /api/history/diff': 'action:history_diff',
  'POST /api/history/revert-hunk': 'action:revert_history_hunk',
  // integrations/confluence-routes.ts
  'GET /api/integrations/confluence/page/:id': 'action:confluence_page',
  'GET /api/integrations/confluence/search': 'action:confluence_search',
  'GET /api/integrations/confluence/spaces': 'action:confluence_spaces',
  'POST /api/integrations/confluence/page': 'human:outward',
  'PUT /api/integrations/confluence/page/:id': 'human:outward',
  // integrations/connector-routes.ts
  // connection-routes.ts — несколько подключений и каталоги (P207, P212). Завести или поменять
  // подключение — тело с ключом: дело человека (владелец 12.11.2026), как вход и токен адреса.
  'DELETE /api/integrations/connections/:kind/:connId': 'action:remove_integration_connection',
  'GET /api/integrations/connections': 'action:list_integration_connections',
  'GET /api/integrations/gitlab/:connId/catalog/:catalog': 'action:integration_catalog',
  'GET /api/integrations/jira/:connId/catalog/:catalog': 'action:integration_catalog',
  'POST /api/integrations/connections/:kind/:connId/check': 'action:check_integration_connection',
  'PUT /api/integrations/connections/:kind/:connId': 'human:secret',
  'GET /api/integrations/discover': 'human:secret',
  'POST /api/integrations/discover': 'human:secret',
  'DELETE /api/integrations/:id': 'action:forget_integration',
  'GET /api/integrations': 'action:list_integrations',
  'POST /api/integrations/:id/check': 'action:check_integration',
  'PUT /api/integrations/:id': 'action:save_integration',
  // integrations/exchange-routes.ts
  'POST /api/integrations/ci/import': 'human:upload',
  'POST /api/integrations/telegram/test': 'human:outward',
  // Ответы из Telegram: токен отдельного бота и id владельца — решает человек.
  'GET /api/integrations/telegram/answers': 'human:secret',
  'PUT /api/integrations/telegram/answers': 'human:secret',
  'POST /api/integrations/telegram/answers/restart': 'human:secret',
  // Привязка чата к ядру (отпечаток и имя владельца) — тем же классом, что настройка ответов.
  'GET /api/integrations/telegram/answers/core-binding': 'human:secret',
  // Подключение по /start: подтверждение назначает чат уведомлений и владельца ответов.
  'GET /api/integrations/telegram/connect': 'human:secret',
  'POST /api/integrations/telegram/connect': 'human:secret',
  'POST /api/integrations/telegram/connect/cancel': 'human:secret',
  'POST /api/integrations/telegram/connect/confirm': 'human:secret',
  'POST /api/integrations/tms/pull': 'human:outward',
  'POST /api/integrations/tms/push': 'human:outward',
  'POST /api/integrations/webhook/test': 'human:outward',
  // integrations/jira-routes.ts
  'GET /api/integrations/jira/issue/:key': 'action:jira_issue',
  'GET /api/integrations/jira/issue/:key/transitions': 'action:jira_transitions',
  'GET /api/integrations/jira/projects': 'action:jira_projects',
  'GET /api/integrations/jira/search': 'action:jira_search',
  'POST /api/integrations/jira/issue': 'human:outward',
  'POST /api/integrations/jira/issue/:key/comment': 'human:outward',
  'POST /api/integrations/jira/issue/:key/transition': 'human:outward',
  // integrations/link-routes.ts
  'DELETE /api/integrations/links': 'action:remove_integration_link',
  'GET /api/integrations/links': 'action:list_integration_links',
  'PUT /api/integrations/links': 'action:save_integration_link',
  // integrations/mcp-routes.ts
  'DELETE /api/integrations/mcp/connect': 'action:atlassian_mcp_disconnect',
  'GET /api/integrations/mcp/connect': 'internal:preview',
  // Подключённый MCP Atlassian пишет наружу без карточки — только согласие человека (28.09).
  'POST /api/integrations/mcp/connect': 'human:consent',
  // media-routes.ts
  'GET /api/media/decks/:id/:format': 'internal:media',
  'GET /api/media/decks/plan': 'internal:media',
  'GET /api/media/images/:id': 'internal:media',
  'GET /api/media/images/plan': 'internal:media',
  'POST /api/media/agent-files': 'internal:callback',
  'POST /api/media/decks': 'human:paid',
  'POST /api/media/decks/block': 'internal:callback',
  'POST /api/media/images': 'human:paid',
  'POST /api/media/images/block': 'internal:callback',
  'POST /api/media/prompt': 'internal:preview',
  // model-routes.ts
  'GET /api/models': 'action:list_models',
  // panel-agent
  'DELETE /api/agent/conversations/:id': 'internal:agent',
  'GET /api/agent/actions': 'internal:agent',
  'GET /api/agent/conversations': 'internal:agent',
  'GET /api/agent/conversations/:id': 'internal:agent',
  'GET /api/agent/help/search': 'action:search_help',
  'GET /api/agent/help/topic': 'action:read_help_topic',
  'GET /api/agent/help/topics': 'action:list_help_topics',
  'GET /api/agent/journal': 'internal:agent',
  'GET /api/agent/pending': 'internal:agent',
  'GET /api/agent/run/:id/stream': 'internal:agent',
  'POST /api/agent/actions/:name': 'internal:agent',
  'POST /api/agent/pending/:id': 'internal:agent',
  'POST /api/agent/run': 'internal:agent',
  'POST /api/agent/run/:id/stop': 'internal:agent',
  // platform-routes.ts
  'DELETE /api/platforms/:id': 'action:delete_contour',
  'DELETE /api/platforms/:id/agents/sessions/:sessionId': 'action:reset_contour_agent_session',
  'DELETE /api/platforms/:id/spend/exhausted': 'action:clear_contour_exhausted',
  'DELETE /api/platforms/activation-notice': 'internal:ui-state',
  'DELETE /api/platforms/mcp/connect': 'action:contour_mcp_connect',
  'GET /api/platform-run-plan/:consumer': 'internal:preview',
  'GET /api/platforms': 'action:list_contours,contour_status',
  'GET /api/platforms/:id/agents/sessions/:sessionId': 'action:read_contour_agent_session',
  'GET /api/platforms/:id/apply': 'internal:preview',
  'GET /api/platforms/:id/spend': 'action:contour_spend',
  'GET /api/platforms/gateway': 'action:gateway_status',
  'GET /api/platforms/mcp/connect': 'internal:preview',
  'POST /api/platforms/:id/activate': 'action:enable_contour',
  'POST /api/platforms/:id/agents/ask': 'action:ask_contour_agent',
  'POST /api/platforms/:id/apply': 'action:enable_contour,save_contour_draft',
  'POST /api/platforms/:id/check': 'action:probe_contour_url',
  'POST /api/platforms/:id/deactivate': 'action:deactivate_contour',
  'POST /api/platforms/:id/disable': 'action:disable_contour',
  'POST /api/platforms/:id/embeddings': 'action:contour_embeddings',
  'POST /api/platforms/gateway/restart': 'action:restart_gateway',
  'POST /api/platforms/gateway/start': 'action:start_gateway',
  'POST /api/platforms/mcp/connect': 'action:contour_mcp_connect',
  'PUT /api/platforms/:id': 'action:save_contour_draft,enable_contour',
  'PUT /api/platforms/:id/token': 'human:secret',
  // plugin-routes.ts
  'DELETE /api/plugins/marketplaces/:name': 'action:remove_plugin_marketplace',
  'GET /api/plugins': 'action:list_plugins',
  'GET /api/plugins/available': 'action:list_available_plugins',
  'POST /api/plugins/:id/enabled': 'action:toggle_plugin',
  'POST /api/plugins/:id/uninstall': 'action:uninstall_plugin',
  'POST /api/plugins/:id/update': 'action:update_plugin',
  'POST /api/plugins/install': 'action:install_plugin',
  'POST /api/plugins/marketplaces': 'action:add_plugin_marketplace',
  'POST /api/plugins/scaffold': 'action:scaffold_plugin',
  // portability-carry-routes.ts
  'GET /api/portability/carry': 'foreign-cli',
  'POST /api/portability/carry/apply': 'foreign-cli',
  // portability-routes.ts
  'DELETE /api/portability/subscription': 'foreign-cli',
  'GET /api/portability/fidelity': 'action:portability_fidelity',
  'GET /api/portability/passport': 'action:read_env_passport',
  'GET /api/portability/subscriptions': 'action:list_portability_subscriptions',
  'GET /api/portability/transfer': 'action:portability_plan,portability_transfer',
  'POST /api/portability/apply': 'action:apply_portability',
  'POST /api/portability/plan': 'internal:preview',
  'POST /api/portability/probe': 'foreign-cli',
  'POST /api/portability/revert': 'action:revert_portability',
  'POST /api/portability/subscription/apply': 'foreign-cli',
  'POST /api/portability/subscription/drift/apply': 'foreign-cli',
  'POST /api/portability/subscription/drift/plan': 'foreign-cli',
  'POST /api/portability/subscription/plan': 'foreign-cli',
  'PUT /api/portability/subscription': 'foreign-cli',
  // project-files-routes.ts
  'DELETE /api/project-files/view': 'internal:ui-state',
  'GET /api/project-files/changes': 'action:read_project_changes',
  'GET /api/project-files/content': 'action:read_project_file',
  'GET /api/project-files/layout': 'internal:ui-state',
  'GET /api/project-files/raw': 'internal:media',
  'GET /api/project-files/tree': 'action:list_project_files',
  'GET /api/project-files/view': 'internal:ui-state',
  'PUT /api/project-files/content': 'human:code-write',
  'PUT /api/project-files/layout': 'internal:ui-state',
  'PUT /api/project-files/view': 'internal:ui-state',
  // project-git-routes.ts
  'GET /api/project-git': 'action:project_git_status',
  'GET /api/project-git/mirror-settings': 'action:read_project_copy_settings',
  'GET /api/project-git/split-settings': 'internal:preview',
  'GET /api/project-git/worktrees': 'action:list_worktrees',
  'GET /api/project-git/worktrees/bootstrap-log': 'action:read_worktree_bootstrap_log',
  'POST /api/project-git/branch': 'action:git_create_branch',
  'POST /api/project-git/checkout': 'action:git_checkout',
  'POST /api/project-git/commit': 'action:git_commit',
  'POST /api/project-git/pull': 'action:git_pull',
  'POST /api/project-git/push': 'human:outward',
  'POST /api/project-git/worktrees/add': 'action:add_worktree',
  'POST /api/project-git/worktrees/bootstrap': 'action:bootstrap_worktree',
  'POST /api/project-git/worktrees/mirror': 'action:mirror_worktree',
  'POST /api/project-git/worktrees/remove': 'action:remove_worktree',
  'PUT /api/project-git/mirror-settings': 'action:save_project_mirror_settings',
  'PUT /api/project-git/split-settings': 'action:save_project_split_settings',
  // project-local-routes.ts
  'GET /api/projects/:id/local': 'action:read_project_local_config',
  'GET /api/projects/local': 'action:read_project_local_config',
  'GET /api/projects/:id/local-layer': 'gap:P3',
  'PUT /api/projects/:id/local-layer': 'gap:P3',
  // project-routes.ts
  'DELETE /api/projects/:id': 'action:delete_project',
  'DELETE /api/projects/:id/mcp/:serverId': 'action:delete_project_mcp_server',
  'DELETE /api/projects/:id/permissions/:permId': 'action:remove_project_permission',
  'GET /api/projects': 'action:list_projects',
  'GET /api/projects/:id/mcp': 'action:list_project_mcp',
  'GET /api/projects/:id/permissions': 'action:list_project_permissions',
  'GET /api/projects/:id/rules': 'action:read_project_claude_md',
  'POST /api/projects': 'action:create_project',
  'POST /api/projects/:id/mcp': 'action:save_project_mcp_server',
  'POST /api/projects/:id/mcp/:serverId/enabled': 'action:toggle_project_mcp_server',
  'POST /api/projects/:id/permissions': 'action:add_project_permission',
  'PUT /api/projects/:id/mcp/:serverId': 'action:save_project_mcp_server',
  'PUT /api/projects/:id/permissions/:permId': 'action:edit_project_permission',
  'PUT /api/projects/:id/rules': 'action:save_project_claude_md',
  // project-runner-routes.ts
  'GET /api/project-runner': 'internal:preview',
  'GET /api/project-runner/describe': 'action:describe_project_runner',
  'GET /api/project-runner/port': 'internal:preview',
  'POST /api/project-runner/autostart': 'action:set_project_runner_autostart',
  'POST /api/project-runner/autostart/clear': 'internal:ui-state',
  'POST /api/project-runner/free-port': 'action:free_port',
  'POST /api/project-runner/settings': 'action:save_project_runner_settings',
  'POST /api/project-runner/start': 'action:start_project_runner',
  'POST /api/project-runner/stop': 'action:stop_project_runner',
  // Набор «Запустить всё» и Compose проекта: у агента панели этих действий пока нет.
  'POST /api/project-runner/group': 'gap:P3',
  'POST /api/project-runner/start-all': 'gap:P3',
  'POST /api/project-runner/stop-all': 'gap:P3',
  // site-preview/site-preview-routes.ts — окно сайта в чате и выбор элемента (D20): рамка
  // и выбор есть только у окна панели, агенту нечем на них смотреть.
  'POST /api/site-preview': 'gap:P3',
  'POST /api/site-preview/:siteId/pick': 'internal:ui-state',
  // compose-routes.ts
  'GET /api/compose': 'gap:P3',
  'POST /api/compose/action': 'gap:P3',
  // database-routes.ts — агент ходит в базу своим переходником MCP, не через ассистента панели.
  'GET /api/database/connections': 'gap:P3',
  'POST /api/database/connections': 'gap:P3',
  'POST /api/database/connections/remove': 'gap:P3',
  'GET /api/database/schema': 'gap:P3',
  'POST /api/database/query': 'gap:P3',
  'GET /api/database/migrations': 'gap:P3',
  'GET /api/database/mcp': 'internal:preview',
  // Запись переходника в конфигурацию CLI — только кнопкой человека, как у Atlassian.
  'POST /api/database/mcp': 'human:consent',
  // backend-guard-routes.ts — защиту ставит и снимает только человек: агент,
  // снявший себе вопрос перед DROP, обесценил бы её целиком.
  'GET /api/backend-guard': 'internal:preview',
  'POST /api/backend-guard/check': 'internal:preview',
  'POST /api/backend-guard/install': 'human:rights',
  'PUT /api/backend-guard/settings': 'human:rights',
  'POST /api/backend-guard/remove': 'human:rights',
  // api-explorer-routes.ts — запрос к API разработчика шлёт только человек: агенту
  // для своего сервиса хватает curl в терминале, где его видит защита бэкенда.
  'GET /api/api-explorer': 'internal:preview',
  'GET /api/api-explorer/spec': 'internal:preview',
  'GET /api/api-explorer/history': 'internal:preview',
  'POST /api/api-explorer/sources': 'human:rights',
  'POST /api/api-explorer/sources/remove': 'human:rights',
  'POST /api/api-explorer/postman': 'human:rights',
  'POST /api/api-explorer/send': 'human:rights',
  'PUT /api/api-explorer/settings': 'human:rights',
  'POST /api/api-explorer/history/clear': 'human:rights',
  // logs-routes.ts — только чтение вывода своих целей и сервисов.
  'GET /api/logs/sources': 'internal:preview',
  'GET /api/logs': 'internal:preview',
  // project-tests/case-history-routes.ts
  'GET /api/project-tests/case-history': 'action:read_tests_report',
  'GET /api/project-tests/flaky': 'action:read_tests_report',
  // project-tests/coverage-routes.ts
  'POST /api/project-tests/coverage': 'action:coverage',
  'POST /api/project-tests/defects/refresh': 'action:refresh_defect_states',
  // project-tests/defect-routes.ts
  'POST /api/project-tests/defect': 'action:draft_defect',
  'POST /api/project-tests/defect/create': 'human:outward',
  // project-tests/draft-routes.ts
  'GET /api/project-tests/drafts': 'action:list_test_drafts',
  'POST /api/project-tests/draft/apply': 'action:draft_cases',
  'POST /api/project-tests/draft/auto': 'action:set_draft_auto_accept',
  'POST /api/project-tests/draft/from-chat': 'gap:P3',
  'POST /api/project-tests/draft/reject': 'action:reject_draft',
  'POST /api/project-tests/draft/rollback': 'action:rollback_draft',
  // project-tests/mutation-routes.ts
  'GET /api/project-tests/mutation': 'internal:ui-state',
  'POST /api/project-tests/mutation': 'human:code-write',
  'POST /api/project-tests/mutation/stop': 'internal:ui-state',
  // project-tests/e2e-routes.ts
  'DELETE /api/project-tests/e2e': 'action:remove_e2e_folder',
  'GET /api/project-tests/e2e': 'action:read_tests_report',
  'GET /api/project-tests/pyramid': 'action:read_tests_report',
  'POST /api/project-tests/e2e': 'action:create_e2e_folder',
  'POST /api/project-tests/e2e/run': 'action:run_e2e_tests',
  'POST /api/project-tests/e2e/run/stop': 'action:stop_e2e_tests',
  'POST /api/project-tests/e2e/sync': 'action:sync_e2e_tests',
  // project-tests/automation-routes.ts — команду прогона панель потом исполняет
  // сама: записать её может только человек.
  'GET /api/project-tests/automation': 'internal:preview',
  'PUT /api/project-tests/automation': 'human:code-write',
  'DELETE /api/project-tests/automation': 'human:code-write',
  'POST /api/project-tests/e2e/adopt': 'gap:P3',
  // project-tests/recorded-routes.ts — спек записи панель потом исполняет сама (code-write);
  // проход по стенду и «Прогнать все» с задачей на расхождение тратят модель (paid). Список —
  // состояние вкладки (кейсы и ход «Прогнать все»): ни одно действие агента его не читает.
  'GET /api/project-tests/recorded': 'internal:ui-state',
  'POST /api/project-tests/recorded': 'human:code-write',
  'POST /api/project-tests/recorded/walk': 'human:paid',
  'POST /api/project-tests/recorded/replay': 'human:paid',
  'POST /api/project-tests/recorded/verdict': 'internal:ui-state',
  // Хук конца хода пишет в настройки CLI проекта команду, которую CLI потом
  // исполняет сам: включать и выключать его может только человек.
  'GET /api/project-tests/turn-hooks': 'internal:preview',
  'PUT /api/project-tests/turn-hooks': 'human:code-write',
  // project-tests/health-routes.ts
  'GET /api/project-tests/lint': 'action:lint_tests',
  'GET /api/project-tests/quarantine': 'action:read_tests_report',
  'GET /api/project-tests/risk': 'action:read_tests_report',
  'GET /api/project-tests/taxonomy': 'action:read_tests_report',
  // project-tests/import-routes.ts
  'GET /api/project-tests/export': 'human:download',
  'GET /api/project-tests/run/export': 'human:download',
  'POST /api/project-tests/import/cases': 'human:upload',
  'POST /api/project-tests/import/results': 'human:upload',
  // project-tests/library-routes.ts
  'DELETE /api/project-tests/case': 'action:delete_test_case',
  'DELETE /api/project-tests/environment': 'action:delete_test_environment',
  'DELETE /api/project-tests/group': 'action:delete_test_group',
  'DELETE /api/project-tests/shared-step': 'action:delete_shared_step',
  'DELETE /api/project-tests/view': 'action:delete_test_view',
  'GET /api/project-tests': 'action:list_test_groups,list_cases,last_run,read_tests_report',
  'GET /api/project-tests/defaults': 'action:list_default_test_groups',
  'POST /api/project-tests/bulk': 'action:bulk_edit_cases,bulk_delete_cases',
  'POST /api/project-tests/case': 'action:save_test_case',
  'POST /api/project-tests/convention': 'action:install_test_convention',
  'POST /api/project-tests/environment': 'action:save_test_environment',
  'POST /api/project-tests/group': 'action:save_test_group',
  'POST /api/project-tests/group/update': 'action:save_test_group',
  'POST /api/project-tests/schema': 'action:save_test_schema',
  'POST /api/project-tests/shared-step': 'action:save_shared_step',
  'POST /api/project-tests/view': 'action:save_test_view',
  // project-tests/manual-routes.ts
  'GET /api/project-tests/baselines': 'action:read_tests_report',
  'GET /api/project-tests/manual': 'action:read_tests_report',
  'POST /api/project-tests/attachment': 'action:attach_test_note',
  'POST /api/project-tests/baseline': 'human:upload',
  'POST /api/project-tests/baseline/accept': 'action:accept_baseline',
  'POST /api/project-tests/manual/cancel': 'action:cancel_manual_run',
  'POST /api/project-tests/manual/finish': 'action:finish_manual_run',
  'POST /api/project-tests/manual/result': 'action:record_manual_result',
  'POST /api/project-tests/manual/start': 'action:start_manual_run',
  // project-tests/plan-routes.ts
  'DELETE /api/project-tests/plan': 'action:delete_test_plan',
  'GET /api/project-tests/plan/points': 'action:read_tests_report',
  'GET /api/project-tests/plan/preview': 'internal:preview',
  'GET /api/project-tests/plans': 'action:read_tests_report',
  'POST /api/project-tests/plan': 'action:save_test_plan',
  'POST /api/project-tests/plan/build': 'action:build_test_plan',
  // project-tests/publish-routes.ts
  'POST /api/project-tests/run/publish': 'human:outward',
  // project-tests/release-routes.ts
  'GET /api/project-tests/release': 'action:read_tests_report',
  'GET /api/project-tests/release/export': 'human:download',
  'GET /api/project-tests/release/pdf': 'human:download',
  // project-tests/run-routes.ts
  'GET /api/project-tests/history': 'action:read_tests_report',
  'GET /api/project-tests/impact': 'action:read_tests_report',
  'GET /api/project-tests/report': 'action:read_tests_report',
  'GET /api/project-tests/run': 'action:read_test_run',
  'GET /api/project-tests/run/diff': 'action:read_tests_report',
  'GET /api/project-tests/run/pdf': 'human:download',
  'GET /api/project-tests/runs': 'action:last_run,list_test_runs',
  'POST /api/project-tests/run': 'action:run_tests',
  'POST /api/project-tests/stop': 'action:stop_tests',
  // project-tests/secret-routes.ts
  'DELETE /api/project-tests/env-secret': 'human:secret',
  'GET /api/project-tests/env-secrets': 'human:secret',
  'POST /api/project-tests/env-secret': 'human:secret',
  // prompt-gate-routes.ts
  'GET /api/prompt-gate': 'human:prompt-gate',
  'PUT /api/prompt-gate': 'human:prompt-gate',
  // prompt-routes.ts
  'DELETE /api/prompts/:id': 'human:prompts',
  'GET /api/prompts': 'human:prompts',
  'GET /api/prompts/:id': 'human:prompts',
  'PUT /api/prompts/:id': 'human:prompts',
  // provider-chat-routes.ts
  'DELETE /api/provider-chat/chats/:id': 'foreign-cli',
  'DELETE /api/provider-chat/chats/:id/queue/:queuedId': 'foreign-cli',
  'GET /api/provider-chat/chats': 'foreign-cli',
  'GET /api/provider-chat/chats/:id': 'foreign-cli',
  // chat/outside-relay-routes.ts — сессии вне панели под контролем с телефона.
  // Регистрация, ожидание и забор сообщений — обратный вызов хука; решение,
  // отпускание запроса, сообщение в чужой ход и переключатель — человек.
  'GET /api/outside/relay': 'internal:ui-state',
  'PATCH /api/outside/relay': 'human:rights',
  'POST /api/outside/asks': 'internal:callback',
  'GET /api/outside/asks/:id/wait': 'internal:callback',
  'POST /api/outside/asks/:id/answer': 'human:rights',
  'POST /api/outside/asks/:id/release': 'human:rights',
  'GET /api/outside/messages': 'internal:ui-state',
  'POST /api/outside/messages': 'human:rights',
  'POST /api/outside/messages/take': 'internal:callback',
  'GET /api/provider-chat/chats/:id/status': 'foreign-cli',
  'GET /api/provider-chat/chats/:id/stream': 'foreign-cli',
  'PATCH /api/provider-chat/chats/:id': 'foreign-cli',
  'POST /api/provider-chat/chats': 'foreign-cli',
  // Ответ на запрос прав чужого CLI — как у Claude (`permission-decision`): только человек.
  'POST /api/provider-chat/chats/:id/permissions/:askId': 'human:rights',
  'POST /api/provider-chat/chats/:id/restart': 'foreign-cli',
  'POST /api/provider-chat/chats/:id/queue/:queuedId/send': 'foreign-cli',
  'POST /api/provider-chat/chats/:id/send': 'foreign-cli',
  'POST /api/provider-chat/chats/:id/stop': 'foreign-cli',
  // provider-chat-projects-route.ts
  'GET /api/provider-chat/projects': 'foreign-cli',
  // provider-check-routes.ts
  'GET /api/providers/checks': 'action:read_provider_checks',
  'POST /api/providers/:id/check': 'action:run_provider_check',
  // provider-compare-routes.ts
  'GET /api/provider-compare': 'action:compare_providers',
  'POST /api/provider-migrate': 'foreign-cli',
  // provider-env-routes.ts
  'GET /api/provider-env': 'foreign-cli',
  'PUT /api/provider-env': 'foreign-cli',
  // provider-hooks-routes.ts
  'GET /api/provider-hooks': 'foreign-cli',
  'PUT /api/provider-hooks': 'foreign-cli',
  // provider-instructions-routes.ts
  'GET /api/provider-instructions': 'foreign-cli',
  'GET /api/provider-instructions/file': 'foreign-cli',
  'PUT /api/provider-instructions': 'foreign-cli',
  'PUT /api/provider-instructions/file': 'foreign-cli',
  // provider-keys-routes.ts
  'DELETE /api/provider-keys/:id': 'foreign-cli',
  'GET /api/provider-keys': 'foreign-cli',
  'GET /api/provider-runner': 'foreign-cli',
  'PUT /api/provider-keys/:id': 'foreign-cli',
  // provider-mcp-routes.ts
  'DELETE /api/provider-mcp/:id': 'foreign-cli',
  'GET /api/provider-mcp': 'foreign-cli',
  'POST /api/provider-mcp': 'foreign-cli',
  'PUT /api/provider-mcp/:id': 'foreign-cli',
  // provider-permissions-routes.ts
  'GET /api/provider-permissions': 'foreign-cli',
  'PUT /api/provider-permissions': 'foreign-cli',
  // provider-plugins-routes.ts
  'DELETE /api/provider-plugins/file': 'foreign-cli',
  'GET /api/provider-plugins': 'foreign-cli',
  'GET /api/provider-plugins/file': 'foreign-cli',
  'PUT /api/provider-plugins/file': 'foreign-cli',
  'PUT /api/provider-plugins/packages': 'foreign-cli',
  'POST /api/provider-plugins/installed': 'foreign-cli',
  'POST /api/provider-plugins/installed/:name/:action': 'foreign-cli',
  'DELETE /api/provider-plugins/installed/:name': 'foreign-cli',
  'POST /api/provider-plugins/marketplaces': 'foreign-cli',
  'POST /api/provider-plugins/marketplaces/:name/upgrade': 'foreign-cli',
  'DELETE /api/provider-plugins/marketplaces/:name': 'foreign-cli',
  // provider-preview-routes.ts
  'POST /api/provider-preview': 'foreign-cli',
  // provider-project/env-routes.ts
  'GET /api/projects/:id/provider/env': 'foreign-cli',
  'PUT /api/projects/:id/provider/env': 'foreign-cli',
  // provider-project/hooks-routes.ts
  'GET /api/projects/:id/provider/hooks': 'foreign-cli',
  'PUT /api/projects/:id/provider/hooks': 'foreign-cli',
  // provider-project/info-routes.ts
  'GET /api/projects/:id/provider': 'foreign-cli',
  // provider-project/instructions-routes.ts
  'GET /api/projects/:id/provider/instructions': 'foreign-cli',
  'GET /api/projects/:id/provider/instructions-list': 'foreign-cli',
  'GET /api/projects/:id/provider/instructions-list/file': 'foreign-cli',
  'PUT /api/projects/:id/provider/instructions': 'foreign-cli',
  'PUT /api/projects/:id/provider/instructions-list': 'foreign-cli',
  'PUT /api/projects/:id/provider/instructions-list/file': 'foreign-cli',
  // provider-project/mcp-routes.ts
  'DELETE /api/projects/:id/provider/mcp/:serverId': 'foreign-cli',
  'GET /api/projects/:id/provider/mcp': 'foreign-cli',
  'POST /api/projects/:id/provider/mcp': 'foreign-cli',
  'PUT /api/projects/:id/provider/mcp/:serverId': 'foreign-cli',
  // provider-project/permissions-routes.ts
  'GET /api/projects/:id/provider/permissions': 'foreign-cli',
  'PUT /api/projects/:id/provider/permissions': 'foreign-cli',
  // provider-project/plugins-routes.ts
  'DELETE /api/projects/:id/provider/plugins/file': 'foreign-cli',
  'GET /api/projects/:id/provider/plugins': 'foreign-cli',
  'GET /api/projects/:id/provider/plugins/file': 'foreign-cli',
  'PUT /api/projects/:id/provider/plugins/file': 'foreign-cli',
  'PUT /api/projects/:id/provider/plugins/packages': 'foreign-cli',
  // provider-project/rules-routes.ts
  'DELETE /api/projects/:id/provider/rules/rule': 'foreign-cli',
  'GET /api/projects/:id/provider/rules': 'foreign-cli',
  'GET /api/projects/:id/provider/rules/rule': 'foreign-cli',
  'PUT /api/projects/:id/provider/rules/rule': 'foreign-cli',
  // provider-project/skills-routes.ts
  'DELETE /api/projects/:id/provider/skills/skill': 'foreign-cli',
  'GET /api/projects/:id/provider/skills': 'foreign-cli',
  'GET /api/projects/:id/provider/skills/skill': 'foreign-cli',
  'PUT /api/projects/:id/provider/skills/skill': 'foreign-cli',
  // provider-rules-routes.ts
  'DELETE /api/provider-rules/rule': 'foreign-cli',
  'GET /api/provider-rules': 'foreign-cli',
  'GET /api/provider-rules/rule': 'foreign-cli',
  'PUT /api/provider-rules/rule': 'foreign-cli',
  // provider-skills-routes.ts
  'DELETE /api/provider-skills/skill': 'foreign-cli',
  'GET /api/provider-skills': 'foreign-cli',
  'GET /api/provider-skills/skill': 'foreign-cli',
  'PUT /api/provider-skills/skill': 'foreign-cli',
  // mobile-apk-routes/mobile-apk-routes.ts — сборка и установка APK телефона: решает
  // человек (десять минут сборки, запись на подключённый телефон).
  'GET /api/mobile/apk': 'human:remote',
  'GET /api/mobile/apk/file': 'human:download',
  'POST /api/mobile/apk/build': 'human:remote',
  'POST /api/mobile/apk/cancel': 'human:remote',
  'POST /api/mobile/apk/install': 'human:remote',
  // phone-signing-routes/phone-signing-routes.ts — подпись решений ключом телефона:
  // привязка, отзыв и режим — только человек, агент панели их не трогает.
  'GET /api/phone-signing': 'human:remote',
  // work-volume-routes.ts — сводка рабочего тома для карточки «Настройки → Общие»: только
  // чтение, включает том человек через строгий суд ядра (`POST /api/core/config`).
  'GET /api/work-volume': 'internal:ui-state',
  'POST /api/phone-signing/devices': 'human:remote',
  'POST /api/phone-signing/devices/:id/revoke': 'human:remote',
  'POST /api/phone-signing/mode': 'human:remote',
  // power-routes.ts — усыпить компьютер с телефона: только человек, агент панели
  // машину не выключает (обратно её с телефона не поднять).
  'GET /api/power': 'human:remote',
  'POST /api/power': 'human:remote',
  // remote-routes.ts
  'DELETE /api/remote/devices': 'human:remote',
  'GET /api/remote': 'human:remote',
  'PATCH /api/remote': 'human:remote',
  'POST /api/remote/devices': 'human:remote',
  'POST /api/remote/test': 'human:remote',
  'POST /api/remote/token': 'human:remote',
  // resource-routes.ts
  'DELETE /api/resources/:kind/:id/file': 'action:delete_skill_file',
  'GET /api/resources/:kind/:id/file': 'action:read_skill_file',
  'GET /api/resources/:kind/:id/files': 'action:list_skill_files',
  'GET /api/resources/:kind/templates': 'action:list_skill_templates',
  'POST /api/resources/:kind/:id/apply-template': 'action:apply_skill_template',
  'POST /api/resources/:kind/:id/assist': 'internal:assistant',
  'POST /api/resources/:kind/:id/move': 'action:move_skill_file',
  'PUT /api/resources/:kind/:id/file': 'action:save_skill_file',
  // sandbox-routes.ts
  'DELETE /api/sandbox/:id': 'action:sandbox_probe_hook,sandbox_ask',
  'GET /api/sandbox/:id/files': 'action:sandbox_ask',
  'GET /api/sandbox/fixtures': 'action:list_sandbox_fixtures',
  'POST /api/sandbox/:id/stop': 'action:sandbox_ask',
  'POST /api/sandbox/create': 'action:sandbox_probe_hook,sandbox_ask',
  // Вызов инструмента MCP из песочницы может писать наружу — человеку (D2, U5c).
  'POST /api/sandbox/mcp-call': 'human:outward',
  // Список инструментов для той же формы вызова — половина человеческого пути
  // выше. Агенту список инструментов даёт `list_mcp_tools` (`POST /api/mcp/:id/tools`).
  'POST /api/sandbox/mcp-tools': 'human:outward',
  'POST /api/sandbox/probe-hook': 'action:sandbox_probe_hook',
  'POST /api/sandbox/run': 'action:sandbox_ask',
  // script-routes.ts
  'DELETE /api/scripts/*': 'action:delete_script',
  'GET /api/scripts': 'action:list_scripts',
  'GET /api/scripts/*': 'action:read_script',
  'POST /api/scripts': 'action:save_script',
  'PUT /api/scripts/*': 'action:save_script',
  // search-routes.ts
  'GET /api/search': 'action:search_panel',
  // sieve-routes.ts
  'GET /api/sieves': 'action:read_sieves',
  'DELETE /api/sieves/learned/:id': 'action:delete_learned_sieve',
  'POST /api/sieves/learned/:id/accept': 'human:prompts',
  // dev-restart-routes.ts
  'GET /api/dev-restart': 'internal:ui-state',
  'POST /api/dev-restart': 'human:dev-restart',
  // core-proxy-routes.ts — прокладка к ядру (07 фаза 2). Число страницы берёт само окно;
  // команда ядру — только рукой человека (решение координатора 28.10: новая строка `human:`
  // сужает доступ, D2 не задет). Этап 11 (P151): ведущему открыты ЧТЕНИЯ — список задач, задача
  // (хвост ленты и вопросы, ждущие человека), отчёт и настройки ведущего; любая запись в ядро —
  // человек. Каждая строка ядра закреплена в `registry-strict.test.ts` в обе стороны.
  'GET /api/core/nonce': 'internal:ui-state',
  'GET /api/core/tasks': 'action:core_tasks',
  'GET /api/core/tasks/:id': 'action:core_task',
  'POST /api/core/commands': 'human:rights',
  // Состояние ядра для окна (значок звеньев) и поток ленты задачи — служебные.
  'GET /api/core/health': 'internal:ui-state',
  'GET /api/core/tasks/:id/events': 'internal:stream',
  'GET /api/core/tasks/:id/sessions/:sid/stream': 'internal:stream',
  'GET /api/core/tasks/:id/report': 'action:core_report',
  // Чтения ядра, которые окно умеет, а ведущему пока не нужны (этап 9).
  'GET /api/core/routes': 'gap:P3',
  'GET /api/core/profiles/:repoKey': 'gap:P3',
  'GET /api/core/records/:id': 'gap:P3',
  'GET /api/core/scenarios': 'gap:P3',
  'GET /api/core/scenarios/:ref': 'gap:P3',
  // Запись сценария и настройки ядра — кнопки человека (этап 11, P151): прежде `gap:P3`,
  // то есть «агент ещё не умеет», а не «агенту нельзя».
  'POST /api/core/scenarios': 'human:rights',
  // Настройки ведущего читает `core_lead_settings` — только свои разделы, прочие не уходят.
  'GET /api/core/config': 'action:core_lead_settings',
  'POST /api/core/config': 'human:rights',
  // Серверы MCP человека по CLI для экрана выбора (этап 10, зона A) — чтение окна.
  'GET /api/core/mcp-offers': 'gap:P3',
  // Оценка перед запуском СОЗДАЁТ задачу (`authority.ts` ядра: `estimate` — человек). До этапа 11
  // строка стояла `internal:preview` («ничего не пишет»), и любое действие могло позвать оценку
  // при сборке своей карточки; ядро её отвергало (pid пира не узнан), панель — нет.
  'POST /api/core/estimate': 'human:rights',
  // Сверка доставки копии судьёй публикации ядра для `tests-cli delivery` — только чтение,
  // не возможность интерфейса (этап 10, G16).
  'GET /api/core/delivery': 'internal:callback',
  // Перенос ключей устройств в ядро — доверие к телефону, полномочие человека (решение
  // координатора этапа 10: новая строка `human:` сужает доступ, D2 не задет).
  'POST /api/core/devices/adopt': 'human:rights',
  // Ревью MR по ссылке открывает задачу ядра, как команда, — полномочие человека (этап 10, F8).
  'POST /api/core/review-link': 'human:rights',
  // «Путь» группы → сценарий: только перевод, ничего не пишет (этап 10, F1).
  'POST /api/core/scenarios/from-path': 'internal:preview',
  // Надзор ядра (этап 10): состояние — для окна; перезапуск и автозапуск при входе в систему
  // (ставит задачу ОС) — согласие человека, как у перезапуска своего сервера моделей.
  'GET /api/core/supervisor': 'internal:ui-state',
  'POST /api/core/supervisor/restart': 'human:consent',
  'POST /api/core/supervisor/autostart': 'human:consent',
  // Агенты ядра (этап 11, W3-19): дерево задачи, узел подробно и агенты разговора читает
  // `core_agents`; поток — окну. Выгрузка — файл jsonl для человека, как выгрузка разговора.
  'GET /api/core/tasks/:id/agents': 'action:core_agents',
  'GET /api/core/tasks/:id/agents/:nodeId': 'action:core_agents',
  'GET /api/core/tasks/:id/agents/stream': 'internal:stream',
  'GET /api/core/tasks/:id/agents/export': 'human:download',
  'GET /api/core/agents': 'action:core_agents',
  // Сброс ключа обучения ведущего (этап 11, P140) — кнопка человека в настройках ведущего.
  'POST /api/core/learned/reset': 'human:rights',
  // Распределитель и активность локальных моделей (этап 11, зона C): ведущему пока не нужны.
  'GET /api/core/allocator': 'gap:P3',
  'GET /api/core/local/activity': 'gap:P3',
  'GET /api/core/local/activity/stream': 'internal:stream',
  // core-proxy/intake-snapshot-route.ts (этап 11, W3-16): снимок задачи трекера для формы запуска
  // ядра. Действия нет (W3-19): снимок нужен только телу оценки, а оценка — кнопка человека;
  // саму задачу агент уже читает `jira_issue`.
  'GET /api/core-intake/tracker-snapshot': 'gap:P3',
  // Доска задач ядра (этап 12): чтение — `core_board` (тот же фильтр «Входящих», что у окна); ход на
  // доске ставит задачу в очередь или в работу — полномочие человека (новая строка `human:`, D2 не
  // задет), а `core_board_prepare` ходов не делает, только открывает доску с выбором.
  'GET /api/core/board': 'action:core_board',
  'POST /api/core/board/move': 'human:rights',
  // Новые записи доски («В очередь», импорт) — тоже ход человека: очередь стартует сама.
  'POST /api/core/board/entries': 'human:rights',
  // Входящие ядра (этап 12, P167): поиск ведущему пока не нужен; записи из выбранного — ход
  // человека (новая строка `human:`), как записи доски.
  'GET /api/core/inbox/search': 'gap:P3',
  'POST /api/core/inbox': 'human:rights',
  // Проход по стенду задачи (этап 12, P177): шаги и спек записи; ведущему пока не нужен.
  'GET /api/core/tasks/:id/walk': 'gap:P3',
};
