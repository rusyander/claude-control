import { capabilityRank, type CapabilityClass } from '@agentdeck/contracts/core/capability';
import type { CoreConfig } from '@agentdeck/contracts/core/config';
import type { Fusion } from '@agentdeck/contracts/core/fusion';
import { LEAD_ROLES, type Delegation } from '@agentdeck/contracts/core/lead';
import { delegationOf, fusionOf } from '@agentdeck/contracts/core/lead-resolve';
import type { ConfigWarning } from '../../platform/core-config/state.ts';
import { routeCapabilitiesOf } from '../economy-wiring/route-capabilities.ts';

/**
 * Предупреждения записи настройки (этап 7, 06:108-112, 06:22): что новая настройка РАСШИРЯЕТ
 * относительно действующей — снятая маска `grantRequired`, добавленный путь чтения `readAllow`,
 * убранный пункт человека или «спрашивать» → «сам», добавленный доверенный репозиторий, поднятый
 * класс модели маршрута, включённое делегирование или слияние планов и их добавленные строки. Запись
 * не запрещается (её доказал человек), но расширение названо в ответе и в журнале ядра — его
 * видно, а не угадывают по разнице файлов. Сужения молчат.
 */

const NO_POINTS = { actionClasses: [], pathGlobs: [], trackerWrites: 'ask', forgeWrites: 'ask' };

function missing<T>(before: readonly T[], after: readonly T[]): T[] {
  const kept = new Set(after);
  return [...new Set(before)].filter((x) => !kept.has(x));
}

function grantRows(doc: CoreConfig): string[] {
  return (doc.grantRequired ?? []).flatMap((row) =>
    row.globs.flatMap((glob) => row.ops.map((op) => `${row.project} ${glob} [${op}]`)),
  );
}

function readRows(doc: CoreConfig): string[] {
  return Object.entries(doc.readAllow ?? {}).flatMap(([repo, paths]) =>
    paths.map((path) => `${repo} += ${path}`),
  );
}

export function configWidenings(before: CoreConfig, after: CoreConfig): ConfigWarning[] {
  const out: ConfigWarning[] = [];
  for (const row of missing(grantRows(before), grantRows(after))) {
    out.push({ section: 'grantRequired', detail: `removed ${row}` });
  }
  for (const row of missing(readRows(after), readRows(before))) {
    out.push({ section: 'readAllow', detail: `added ${row}` });
  }
  const was = before.humanPoints ?? NO_POINTS;
  const now = after.humanPoints ?? NO_POINTS;
  for (const key of ['actionClasses', 'pathGlobs'] as const) {
    for (const item of missing(was[key], now[key])) {
      out.push({ section: 'humanPoints', detail: `removed ${key} ${item}` });
    }
  }
  for (const key of ['trackerWrites', 'forgeWrites'] as const) {
    if (was[key] === 'ask' && now[key] === 'auto') {
      out.push({ section: 'humanPoints', detail: `${key} ask -> auto` });
    }
  }
  for (const repo of missing(after.trustedRepos ?? [], before.trustedRepos ?? [])) {
    out.push({ section: 'trustedRepos', detail: `added ${repo}` });
  }
  // Другой исполняемый файл CLI — другой код в каждой следующей сессии: названо, как расширение.
  // Снятый путь возвращает поиск по PATH и молчит.
  const paths = before.cliPaths ?? {};
  for (const [adapter, path] of Object.entries(after.cliPaths ?? {})) {
    if (paths[adapter] !== path) out.push({ section: 'cliPaths', detail: `${adapter} -> ${path}` });
  }
  // Сервер человека, отданный виду шага, — новые инструменты модели в каждой следующей сессии.
  const picked = (doc: CoreConfig): string[] =>
    Object.entries(doc.mcpPicks ?? {}).flatMap(([kind, ids]) =>
      (ids ?? []).map((id) => `${kind}:${id}`),
    );
  for (const row of missing(picked(after), picked(before))) {
    out.push({ section: 'mcpPicks', detail: `added ${row}` });
  }
  // Этап 12 (08e, P183): автоочередь источника входящих — записи стартуют без хода человека;
  // комментарий назад — запись в трекер и форж от задач из входящих (D18). Тождество источника —
  // имя, система и подключение (P211): тот же источник, перенаправленный на другой экземпляр,
  // запускает задачи из чужих тикетов — названо заново. Область (проекты, доски), метки и запрос —
  // нет: сужение и расширение внутри того же экземпляра, как правка меток до подключений.
  const queued = (doc: CoreConfig): Map<string, string> =>
    new Map(
      (doc.inbox?.sources ?? [])
        .filter((s) => s.enabled && s.autoQueue === true)
        // Подключение = вид — то же основное, что и без поля.
        .map((s) => [`${s.id}|${s.system}|${s.connection ?? s.system}`, s.id] as const),
    );
  const queuedBefore = queued(before);
  for (const [identity, id] of queued(after)) {
    if (!queuedBefore.has(identity)) out.push({ section: 'inbox', detail: `autoQueue on ${id}` });
  }
  if (after.inbox?.commentBack === true && before.inbox?.commentBack !== true) {
    out.push({ section: 'inbox', detail: 'commentBack on' });
  }
  // Этап 12 (D29, P187): привязанный владелец Telegram открывает человеческий канал; новая привязка
  // поверх прежней — другой человек или бот, тоже расширение. Снятая (`null`) молчит.
  const owner = after.telegram?.owner ?? null;
  if (owner !== null && owner !== (before.telegram?.owner ?? null)) {
    out.push({
      section: 'telegram',
      detail: before.telegram?.owner ? 'owner rebound' : 'owner bound',
    });
  }
  // W2-D: репозиторий записей `/task` — запись из Telegram стартует в нём без выбора на доске.
  const tgRepos = (doc: CoreConfig): string[] => (doc.telegram?.repos ?? []).map((r) => r.path);
  for (const path of missing(tgRepos(after), tgRepos(before))) {
    out.push({ section: 'telegram', detail: `task repo ${path}` });
  }
  // Этап 13 (P205): снятие входов суда — новый файл на диске с фактами каждой задачи (пути и
  // секреты под маской, но всё равно запись, которой раньше не было).
  if (after.proof?.captureTierInputs === true && before.proof?.captureTierInputs !== true) {
    out.push({ section: 'proof', detail: 'captureTierInputs off -> on' });
  }
  // Рабочий том: временные каталоги и копии задач переезжают на другой том — названо при
  // включении и при смене корня под включённым томом. Выключение молчит (возврат к прежнему).
  const volumeWas = before.workVolume?.enabled === true ? before.workVolume.root : null;
  const volumeNow = after.workVolume?.enabled === true ? after.workVolume.root : null;
  if (volumeNow !== null && volumeWas === null) {
    out.push({ section: 'workVolume', detail: `enabled off -> on (${volumeNow})` });
  } else if (volumeNow !== null && volumeWas !== null && volumeNow !== volumeWas) {
    out.push({ section: 'workVolume', detail: `root ${volumeWas} -> ${volumeNow}` });
  }
  out.push(...routeClassWidenings(before, after), ...leadWidenings(before, after));
  return out;
}

/**
 * Этап 18 (F-126): класс своей модели, сервера человека или заглушки, поднятый выше прежнего (или
 * названный впервые), даёт делегату более трудные куски — расширение. Снятый или сниженный молчит.
 */
function routeClassWidenings(before: CoreConfig, after: CoreConfig): ConfigWarning[] {
  const was = routeCapabilitiesOf(before.routes);
  const out: ConfigWarning[] = [];
  for (const [route, models] of Object.entries(routeCapabilitiesOf(after.routes)))
    for (const [model, now] of Object.entries(models)) {
      const prior = was[route]?.[model];
      if (capabilityRank(now) > capabilityRank(prior ?? 'unknown'))
        out.push({
          section: 'routes',
          detail: `${route}/${model} class ${prior ?? 'unknown'} -> ${now}`,
        });
    }
  return out;
}

/** Ступень нижнего класса роли: `top` выше всех классов, снятого пола нет — ниже всех. */
function floorRank(floor: CapabilityClass | 'top' | undefined): number {
  if (floor === undefined) return -2;
  return floor === 'top' ? Number.POSITIVE_INFINITY : capabilityRank(floor);
}

/**
 * Делегирование и слияние планов по областям (машина и каждый проект до и после записи): по
 * ДЕЙСТВУЮЩЕМУ значению (проект поверх машины, «Максимум качества» держит делегирование выключенным),
 * а не по записанным правкам областей — снятая правка проекта, смена профиля и повтор значения машины
 * в проекте называются так, как они меняют действующее. Расширение делегата — включение, добавленные
 * строки `allow`, поднятый или добавленный класс человека, `implement` false → true, сниженный пол
 * роли. Запись, не изменившая действующее, молчит.
 */
function leadWidenings(before: CoreConfig, after: CoreConfig): ConfigWarning[] {
  // Машина и проекты — разные пространства: проект с ключом `machine` не затирает машину и не
  // читается как она (в названии он помечен `project:`).
  const scopes: { label: string; repoKey: string | null }[] = [{ label: 'machine', repoKey: null }];
  const keys = new Set([
    ...Object.keys(before.lead?.projects ?? {}),
    ...Object.keys(after.lead?.projects ?? {}),
  ]);
  for (const key of keys)
    scopes.push({ label: key === 'machine' ? 'project:machine' : key, repoKey: key });
  const out: ConfigWarning[] = [];
  const say = (detail: string): number => out.push({ section: 'lead', detail });
  for (const { label, repoKey } of scopes) {
    const was = delegationOf({ section: before.lead, repoKey }).delegation;
    const now = delegationOf({ section: after.lead, repoKey }).delegation;
    if (now.enabled && !was.enabled) say(`${label} delegation off -> on`);
    const rows = (d: Delegation): string[] =>
      (d.allow ?? []).flatMap((a) =>
        a.roles.map((role) => `${a.adapter}|${a.route ?? ''}|${a.model ?? ''} ${role}`),
      );
    for (const row of missing(rows(now), rows(was))) say(`${label} delegation allow ${row}`);
    if (now.implement && !was.implement) say(`${label} delegation implement off -> on`);
    const classes = (d: Delegation): Map<string, CapabilityClass> => {
      const named = new Map<string, CapabilityClass>();
      for (const c of d.capabilities ?? []) {
        const key =
          c.adapter || c.route ? `${c.adapter ?? ''}|${c.route ?? ''}|${c.model}` : c.model;
        // Из подходящих строк действует последняя (`economy/capability`): с тем же ключом — она.
        named.set(key, c.capability);
      }
      return named;
    };
    const classesWas = classes(was);
    for (const [key, capability] of classes(now)) {
      const prior = classesWas.get(key);
      if (capabilityRank(capability) > capabilityRank(prior ?? 'unknown'))
        say(`${label} delegation class ${key} ${prior ?? 'unknown'} -> ${capability}`);
    }
    for (const role of LEAD_ROLES) {
      const prior = was.floors?.[role];
      const floor = now.floors?.[role];
      if (floorRank(floor) < floorRank(prior))
        say(`${label} delegation floor ${role} ${prior} -> ${floor ?? 'none'}`);
    }
    const fusionWas = fusionOf({ section: before.lead, repoKey }).fusion;
    const fusionNow = fusionOf({ section: after.lead, repoKey }).fusion;
    if (fusionNow.enabled && !fusionWas.enabled) say(`${label} fusion off -> on`);
    const planners = (f: Fusion): string[] =>
      (f.planners ?? []).map((p) => `${p.adapter}|${p.route ?? ''}|${p.model ?? ''}`);
    for (const row of missing(planners(fusionNow), planners(fusionWas)))
      say(`${label} fusion planner ${row}`);
  }
  return out;
}
