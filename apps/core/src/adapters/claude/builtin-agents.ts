/**
 * Встроенные агенты Claude Code и строка `model:` каждого — факты сборки CLI 2.1.322 (бандл
 * `@anthropic-ai/claude-code/bin/claude.exe`, объекты `{agentType:"…",source:"built-in",…}`).
 * Судья права (D1) судит подагента по ним, когда в описи сеанса агента с этим именем нет:
 * `'inherit'` — модель сеанса (окружение не действует), имя — эта модель, `null` — строки нет,
 * решает `CLAUDE_CODE_SUBAGENT_MODEL`, затем модель сеанса, как у определения человека.
 *
 * Старшинство в бандле (`Y9`): `[built-in, plugin, userSettings, projectSettings, flagSettings,
 * policySettings]` складываются в `Map` по точному `agentType` — определение человека с тем же
 * именем заменяет встроенное целиком, и его `model` (или её отсутствие) решает.
 *
 * `Explore`: `IDe` отдаёт `{inheritCap:"opus"}` — модель сеанса, но не выше opus, когда семейство
 * модели сеанса старше opus; иначе `"inherit"`. Потолок только понижает модель, поэтому суд по
 * модели сеанса — строгая сторона: отказ возможен там, где CLI пустил бы opus, пропуска выше нет.
 *
 * `teammate`, `agent` и прочие имена встроенными определениями не являются. Новая версия CLI —
 * сверить список по бандлу заново (`agentType:"` рядом с `source:"built-in"`).
 */
export const CLAUDE_BUILTIN_AGENT_MODELS: Readonly<Record<string, string | null>> = Object.freeze({
  'general-purpose': null,
  claude: null,
  'statusline-setup': 'sonnet',
  'comment-thread-analyst': 'inherit',
  Plan: 'inherit',
  Explore: 'inherit',
});
