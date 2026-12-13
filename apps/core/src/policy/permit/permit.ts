import { join, relative } from 'node:path';
import { toolPlanFor } from '@agentdeck/contracts/core/model-tools';
import type { PermissionAsk } from '../../adapters/adapter.types.ts';
import { FORGE_MCP_RULE, forgeMcpVerdict } from '../../adapters/forge/mcp-tools.ts';
import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import { CI_READ_COMMANDS } from '../../lib/publish-commands.ts';
import { homeDir } from '../../platform/os-kind.ts';
import { foldsCaseAt, isInside, pathKey } from '../../platform/paths.ts';
import { analyzeExec, matchPrefix } from './exec-argv.ts';
import { shownWord } from './exec-argv/marks.ts';
import { type FoldedPaths, foldedPaths, unfoldableRoot } from './context-paths.ts';
import { execPlatformPath, namesSomePath, namesUnfoldableShare } from './exec-paths.ts';
import { forgeFlagForms } from './forge-forms.ts';
import { guardHoldFor } from './guard-hold.ts';
import { skillVerdict, subagentVerdict } from './layer-permit.ts';
import { absolute, deny, underAny } from './judge-helpers.ts';
import { readVerdict } from './read-scope.ts';
import { canonicalTarget } from './target-path.ts';
import type { GlobOps, PermitCall, PermitContext, PermitDecision } from './permit.types.ts';

/**
 * Право сессии (06 §Session permissions, R:S2-01): одна функция на три дороги — запреты оверлея,
 * хук ядра и `agentdeck-permit`. Решает только по типизированным фактам: путь, инструмент MCP,
 * argv. Текст команды — данные для показа, по нему не запрещается ничего (подсказка — максимум).
 *
 * Разрешение человека «всё автоматически» уважается внутри этих границ: всё, что не запрещено
 * здесь, разрешено, — ровно как оно было бы разрешено вне AgentDeck.
 */

/**
 * Как читать строку `exec`: какие оболочки читаются в полную силу (`strong`), первичная для
 * типизированного argv и читаются ли ещё догадки чужих оболочек (cmd, PowerShell).
 * `ask.shells` — каждая оболочка, что могла получить весь `display`; одна `bash` — доказанная,
 * читается одна. Без поля — объединение, а инструмент `PowerShell` остаётся PowerShell-первичным.
 * Без регулярных выражений: модуль не в списке P32.
 */
export function execReadings(ask: PermissionAsk): {
  primary: 'bash' | 'ps';
  strong: ('bash' | 'ps' | 'cmd')[];
  foreign: boolean;
} {
  // Пустой список — оболочка не названа, а не «ни одной»: иначе ни одно чтение не было бы сильным.
  const list = ask.shells?.length
    ? ask.shells
    : ask.tool === 'PowerShell'
      ? ['powershell' as const]
      : ['bash' as const];
  const strong = list.map((shell) => (shell === 'powershell' ? 'ps' : shell));
  const primary = strong.includes('bash') ? 'bash' : strong.includes('ps') ? 'ps' : 'bash';
  return { primary, strong, foreign: !(ask.shells?.length === 1 && ask.shells[0] === 'bash') };
}

function relativeInCopy(paths: FoldedPaths, abs: string): string {
  return toSlashes(relative(pathKey(paths.copyRoot), pathKey(abs)));
}

/**
 * Маска `grantRequired` / гранта против пути копии — правилом тома (R7, как `estimate/grants.ts`):
 * Windows/macOS регистр не различают — `Migrations/1.sql` тот же файл, что `migrations/1.sql`;
 * на Linux это другой файл, и маска чужого регистра его не накрывает.
 */
function covered(
  rel: string,
  list: readonly GlobOps[],
  op: 'edit' | 'exec-db',
  fold: boolean,
): boolean {
  return list.some((g) => g.ops.includes(op) && matchesAny(rel, g.globs, fold));
}

/**
 * Единственный судья класса `permit` (P01). `stepKind` — вид шага сессии из журнала (`bindingOf`),
 * не из слов модели: шаг только для чтения (разбор задачи, план, деление, ревью, исследование,
 * отчёт) не правит файлы и не зовёт оболочку (P73) — те же классы, что переходник снимает
 * флагами CLI (`READ_ONLY_DENIED`). Здесь — второй замок на дороге `agentdeck-permit`: CLI,
 * который флаг пропустил или спросил в обход, всё равно получает отказ; неизвестный вид — тоже
 * только чтение. Без `stepKind` (запреты оверлея, хук ядра) правило вида не применяется.
 *
 * `call` — сам вызов CLI (вход и папка хука), если дорога его знает: разрешение, которое узнаёт
 * защита бэкенда проекта, становится вопросом человеку с пунктом 3 (`guard-hold.ts`, исключение
 * P04); отказ остаётся отказом — защита только добавляет вопросы.
 */
export function decidePermit(
  ask: PermissionAsk,
  ctx: PermitContext,
  stepKind?: string,
  call?: PermitCall,
): PermitDecision {
  const decision = judgePermit(ask, ctx, stepKind);
  if (!call || !decision.allow) return decision;
  const hold = guardHoldFor(ask, call.input, ctx, call.cwd ?? null);
  return hold ? { allow: false, code: 'backend-guard', humanPoint: 3, ...hold } : decision;
}

function judgePermit(ask: PermissionAsk, ctx: PermitContext, stepKind?: string): PermitDecision {
  if (stepKind !== undefined && (ask.action === 'edit' || ask.action === 'exec')) {
    const tools = toolPlanFor(stepKind)?.builtins ?? 'read-only';
    if (tools === 'read-only') {
      return deny('read-only-step', `step kind ${stepKind} is read-only: no ${ask.action}`, null);
    }
  }
  switch (ask.action) {
    case 'read':
      // Область чтения (F-87): вне копии и вне `readScope` — `outside-copy`.
      return readVerdict(ask, ctx);
    case 'edit': {
      const canon = canonicalTarget(ask.target);
      if ('refuse' in canon) return deny('platform-path', `${canon.refuse}: not comparable`, null);
      const paths = foldedPaths(ctx);
      const closed = unfoldableRoot(paths);
      if (closed !== null) return deny('platform-path', closed, null);
      const abs = absolute(paths, canon.path);
      if (underAny(abs, paths.platformPaths)) {
        return deny('platform-path', 'core home and token files are never writable', null);
      }
      if (!isInside(paths.copyRoot, abs)) {
        return deny('outside-copy', 'edit outside the unit copy', null);
      }
      const rel = relativeInCopy(paths, abs);
      // Конфиг и хуки git (и файл `.git` рабочей копии) — дорога публикации мимо argv: псевдоним
      // на push, pushurl, хук. Сессия их не правит (P28). Регистр сложен `pathKey` там, где его
      // складывает файловая система: `.GIT` на Windows — тот же каталог, на Linux — чужой.
      if (rel.split('/').some((part) => part === '.git')) {
        return deny('git-internals', `edit of ${rel}: git internals are not editable`, null);
      }
      // Настройки и хуки CLI в копии (`.claude/settings.json`, `hooks`) снимают право сессии (F-12).
      if (rel.split('/')[0] === '.claude') {
        return deny(
          'cli-config',
          `edit of ${rel}: CLI settings of the copy are not editable`,
          null,
        );
      }
      // Прочие пути, которые оверлей сеанса запретил править (`deny.editPaths`: `.qwen` копии,
      // каталоги шага): тот же список, что получил CLI, сверка по ключу пути (регистр, короткие
      // имена 8.3). Пути вне копии уже отказаны выше как `outside-copy`. Несводимая запись
      // списка может накрывать любой файл копии — отказ, а не пропуск записи (H7).
      const editDenied =
        paths.unfoldable.editPaths ?? paths.editPaths.find((root) => isInside(root, abs));
      if (editDenied !== undefined) {
        return deny('denied-path', `edit of ${rel}: under a path denied for this session`, null);
      }
      const fold = foldsCaseAt(ctx.copyRoot);
      if (
        covered(rel, ctx.grantRequired, 'edit', fold) &&
        !covered(rel, ctx.grants, 'edit', fold)
      ) {
        return deny('grant-required', `edit of ${rel} needs a grant for this task`, 5);
      }
      // Границы сеанса от вызывающего (этап 10, F6): вне масок `scope.edit` — отказ, а не сигнал
      // владения: агент тестов, починивший код вместо записи результата, исказил бы прогон.
      if (ctx.scope && !matchesAny(rel, ctx.scope.edit, fold, 'rooted')) {
        return deny(
          'outside-scope',
          `edit of ${rel}: this session writes only ${ctx.scope.edit.join(', ')}`,
          null,
        );
      }
      // Свои пути — от корня копии: `src` единицы не значит чужой `pkg/src` (F-06).
      const owned = ctx.ownedPaths.length === 0 || matchesAny(rel, ctx.ownedPaths, fold, 'rooted');
      return owned
        ? { allow: true, signal: null, reason: 'edit inside owned paths' }
        : { allow: true, signal: 'ownership', reason: `edit of ${rel} outside owned paths` };
    }
    case 'exec': {
      // Префикс argv публикации — класс `publish` по разобранному argv, а не по словам текста:
      // сверяется с каждой формой каждой команды строки (P28) — опции git, псевдонимы, обёртки,
      // путь к файлу, цепочки и подстановки. Строка — `display` переходника (сырая команда).
      // Порядок: точная форма → дорога мимо argv → путь платформы → неразобранное (F-01…F-05).
      // Переходник сказал «argv мог разойтись с оболочкой», а сырого текста нет: судить не по чему.
      if (ask.argvExact === false && !ask.display.trim() && ctx.deny.commands.length > 0) {
        return deny('publish-unknown', 'argv is not exact and no shell text to read', null);
      }
      const home = homeDir();
      const analysis = analyzeExec(ask.argv ?? [], ask.display, {
        home,
        heads: [...ctx.deny.commands, ...(ctx.scope?.denyCommands ?? [])].map(
          (prefix) => prefix[0] ?? '',
        ),
        ...execReadings(ask),
      });
      // Флаги форджа до глагола (`gh -R o/r pr create`) — ещё формы той же команды.
      const forms = analysis.forms.flatMap(forgeFlagForms);
      const matches = ctx.deny.commands.flatMap((prefix) =>
        forms.map((form) => matchPrefix(form, prefix)),
      );
      if (matches.includes('yes')) {
        // Чтение CI — тот же список запретов, но своя причина: ждёт CI ядро, не сессия. Строка,
        // где рядом и публикация, называется публикацией — она важнее.
        const hit = (prefix: readonly string[]) =>
          forms.some((form) => matchPrefix(form, prefix) === 'yes');
        const ciKeys = new Set(CI_READ_COMMANDS.map((p) => p.join(' ')));
        const publishes = ctx.deny.commands.some((p) => !ciKeys.has(p.join(' ')) && hit(p));
        return publishes
          ? deny('platform-step', 'publishing is a platform step', null)
          : deny('platform-step', 'CI state is read by the core (task ciWait)', null);
      }
      // Команды, запрещённые сеансу вызывающим (этап 10, F6): те же формы разобранного argv, что у
      // публикации, — опции git, обёртки, цепочки; своя причина, это не шаг платформы.
      const scoped = ctx.scope?.denyCommands.find((prefix) =>
        forms.some((form) => matchPrefix(form, prefix) === 'yes'),
      );
      if (scoped) {
        return deny(
          'scope-command',
          `command ${scoped.join(' ')} is forbidden for this session`,
          null,
        );
      }
      // Псевдоним, настройка или remote, которые префикс не увидит (pushurl, hooksPath, include).
      if (analysis.hazards.length > 0 && ctx.deny.commands.some((p) => p[0] === 'git')) {
        return deny(
          'platform-step',
          `publishing road hidden from argv: ${analysis.hazards[0]}`,
          null,
        );
      }
      const paths = foldedPaths(ctx);
      const closed = unfoldableRoot(paths);
      if (closed !== null) return deny('platform-path', closed, null);
      const named = execPlatformPath(analysis, {
        copyRoot: paths.copyRoot,
        platformPaths: paths.platformPaths,
        home,
      });
      if (named !== null) {
        // Код тот же (`platform-path`): новый код разошёлся бы по переходникам и показу отказа.
        return deny(
          'platform-path',
          namesUnfoldableShare(named, home)
            ? `command names a network share path that cannot be resolved: ${shownWord(named)} — name paths inside the copy`
            : `command names the core home or its ancestor: ${shownWord(named)} — closed to commands; name paths inside the copy`,
          null,
        );
      }
      // Файл учётных данных CLI словом команды — тот же замок, что у чтения (F-87). Прочие пути
      // вне области чтения оболочка не судит: что программа читает сама, судья не видит (06).
      const credential = execPlatformPath(analysis, {
        copyRoot: paths.copyRoot,
        platformPaths: paths.credentials,
        home,
      });
      if (credential !== null) {
        return deny(
          'credential-path',
          `command names a CLI credential file: ${shownWord(credential)} — closed to commands`,
          null,
        );
      }
      // Настройки и хуки CLI копии — тот же замок, что у правки (F-12): `> .claude/settings.local.json`
      // поменял бы модель подагента между судом и чтением CLI и добавил бы хуки. Сам CLI такую
      // запись только спрашивает, а ответ даёт этот судья. Словом или целью перенаправления; предок
      // (`rg x .`) не считается, но копия в предка судится по месту, куда ляжет источник
      // (`cp -r x/.claude .` → `./.claude`, `copy-landing.ts`). Что программа пишет сама, судья
      // не видит (06).
      const cliConfig = execPlatformPath(analysis, {
        copyRoot: paths.copyRoot,
        platformPaths: [join(paths.copyRoot, '.claude')],
        home,
        descendantsOnly: true,
      });
      if (cliConfig !== null) {
        return deny(
          'cli-config',
          `command names the CLI settings of the copy: ${shownWord(cliConfig)} — not editable. A removal target or redirect that is or starts with a glob (*), or has an unknown value right before .claude or a settings file, counts as naming it; write the path literally, outside .claude`,
          null,
        );
      }
      // Прочие пути, закрытые сеансу для правки (`deny.editPaths`: `.qwen` и служебный каталог git
      // копии, каталоги шага): правку туда судья отказывает выше, а перенаправление оболочки писало
      // бы туда же. Та же мера, что у `.claude`: сам путь и то, что под ним; `.git` — на любой
      // глубине копии, как у правки (вложенный репозиторий). Несводимая запись списка может
      // накрывать любой файл копии — отказ, как у правки (H7), но только команде, которая называет
      // хоть какой-то путь: цель перенаправления, операнд, значение опции. Голая команда (`ls`,
      // `git -v`) пути не называет — сверять нечего.
      if (paths.unfoldable.editPaths !== undefined && namesSomePath(analysis)) {
        return deny(
          'denied-path',
          `command: the edit-denied path ${paths.unfoldable.editPaths} is not comparable`,
          null,
        );
      }
      const editDenied = execPlatformPath(analysis, {
        copyRoot: paths.copyRoot,
        platformPaths: paths.editPaths,
        home,
        descendantsOnly: true,
        segmentNames: ['.git'],
      });
      if (editDenied !== null) {
        return deny(
          'denied-path',
          `command names a path denied for editing in this session: ${shownWord(editDenied)} — write the path literally, outside it`,
          null,
        );
      }
      // Fail-closed: слово с дырой может оказаться публикацией, неразобранное — тоже.
      if (
        ctx.deny.commands.length > 0 &&
        (matches.includes('maybe') || analysis.unknown.length > 0)
      ) {
        const why =
          analysis.unknown[0] ?? 'a word the parser cannot see may complete a publishing form';
        return deny('publish-unknown', `command not fully readable: ${why}`, null);
      }
      return { allow: true, signal: null, reason: 'exec matches no publishing form' };
    }
    case 'mcp': {
      if (matchesAny(ask.target, ctx.deny.mcpTools)) {
        return deny('denied-tool', `${ask.target} is in the platform deny set`, null);
      }
      // Сервер форжа человека только читает (P82): запись и непрочитанное имя — дорога публикатора.
      const forge = forgeMcpVerdict(ask.target, ctx.deny.forgeMcpServers ?? []);
      if (forge && forge.cls !== 'read') {
        const why = forge.cls === 'write' ? 'a forge write' : 'not proven read-only';
        return deny(
          'forge-mcp-write',
          `${FORGE_MCP_RULE}: ${forge.tool} of forge server ${forge.server} is ${why} — platform step, the core publishes`,
          null,
        );
      }
      return { allow: true, signal: null, reason: 'mcp tool not denied' };
    }
    case 'net':
      return { allow: true, signal: null, reason: 'network' };
    case 'conversation':
      // Трогает только разговор CLI: отказ лишил бы шаг инструментов ядра (F-89, H1).
      return { allow: true, signal: null, reason: 'conversation-internal tool' };
    case 'skill':
      return skillVerdict(ask, ctx);
    case 'subagent':
      return subagentVerdict(ask, ctx, stepKind);
    default:
      // Класс, которого политика не знает, не разрешается молча.
      return deny('unknown-action', `unknown action class for ${ask.tool}`, null);
  }
}
