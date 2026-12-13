import { existsSync } from 'node:fs';
import type { ChatSummary } from '@agentdeck/contracts';
import { readChats } from '../ChatHistory/ChatHistory.ts';
import { isSandboxPath } from '../ChatArtifacts/ChatArtifacts.ts';
import { BRAND_SLUG, LEGACY_BRAND_SLUG } from '../../../lib/brand.mjs';
import { WORKTREES_DIR_SUFFIX } from '../../project-git/worktrees.ts';
import { workVolumeView } from '../../work-volume/work-volume.ts';

/** Каталог чатов панели под нынешним или прежним именем. */
const PANEL_CHATS_DIR = new RegExp(
  `[\\\\/](?:${BRAND_SLUG}|${LEGACY_BRAND_SLUG})[\\\\/]chats[\\\\/]`,
  'i',
);

/**
 * Перечисление проектов, с которыми работал Claude Code.
 *
 * Транскрипты уже разложены по каталогам проектов в ~/.claude/projects, и в
 * каждом чате записан его рабочий путь (`projectPath`). Поэтому список проектов
 * не требует отдельного обхода диска: он выводится из уже прочитанных чатов —
 * группировкой по каталогу. Так список проектов и список чатов всегда сходятся.
 *
 * Из выборки убираем: песочницы самой панели (это не проекты пользователя) и
 * временные черновики агента во временном каталоге ОС.
 */

export interface ProjectChatRef {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  /** Счётчик неполный: у большого транскрипта середина не сосчитана (см. chatSummarySchema). */
  messageCountPartial?: boolean;
  isSandbox: boolean;
}

export interface ProjectInfo {
  /** Абсолютный путь каталога проекта — как записан в транскриптах. */
  path: string;
  /** Короткое имя для интерфейса — последние сегменты пути. */
  name: string;
  /** Существует ли каталог на диске сейчас (иначе продолжать работу негде). */
  exists: boolean;
  /** Последняя активность по всем чатам проекта, ISO. */
  lastActivity: string;
  /** Сессии, которые велись в этом проекте, — свежие первыми. */
  chats: ProjectChatRef[];
  /**
   * Папка — копия ветки (`<проект>-worktrees/<копия>`, рядом или на рабочем томе): телефон
   * приклеивает её разговоры к проекту по этому полю, не угадывая по строке пути.
   */
  copyOf?: ProjectCopyOf;
}

/** Чья копия: основная копия (путь рядом с репозиторием, косые `/`) и имя каталога копии. */
export interface ProjectCopyOf {
  main: string;
  copy: string;
}

/**
 * Копия ветки по пути папки: путь на рабочем томе сначала читается как копия рядом с
 * репозиторием (`logicalPath`), затем последние два сегмента — `<имя>-worktrees/<копия>`.
 */
export function copyOfPath(
  path: string,
  logical: (path: string) => string = (p) => workVolumeView().logicalPath(p),
): ProjectCopyOf | undefined {
  const parts = logical(path).replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  if (parts.length < 3) return undefined;
  const copy = parts[parts.length - 1] ?? '';
  const holder = parts[parts.length - 2] ?? '';
  if (!copy || !holder.endsWith(WORKTREES_DIR_SUFFIX) || holder === WORKTREES_DIR_SUFFIX) {
    return undefined;
  }
  const main = [...parts.slice(0, -2), holder.slice(0, -WORKTREES_DIR_SUFFIX.length)].join('/');
  return { main, copy };
}

/** Нормализация пути для дедупликации: один каталог пишется по-разному. */
export function normalizePath(path: string): string {
  const unified = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

/** Короткое имя проекта — два последних сегмента пути. */
export function shortName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/') || path;
}

/**
 * Отсев того, что проектом пользователя не является:
 *  - песочница панели в любом расположении (её каталог мог смениться, и старый
 *    `isSandboxPath` его уже не узнаёт — ловим по устойчивому признаку пути);
 *  - временные черновики агента во временном каталоге ОС и scratchpad;
 *  - служебные подкаталоги (`.agent`, скриншоты), а не корни проектов.
 */
export function isNonProject(path: string): boolean {
  return (
    PANEL_CHATS_DIR.test(path) ||
    /[\\/]chats[\\/](?:new|qa)-/i.test(path) ||
    /[\\/](?:AppData[\\/]Local[\\/]Temp|Temp|tmp)[\\/].*claude/i.test(path) ||
    /[\\/]scratchpad(?:[\\/]|$)/i.test(path) ||
    /[\\/](?:\.agent|screenshots|before-after)(?:[\\/]|$)/i.test(path)
  );
}

/**
 * Проекты, сгруппированные из истории чатов. Отсортированы по свежести
 * последней активности. Внутри каждого — его чаты, тоже свежие первыми
 * (порядок наследуется из `readChats`, который уже сортирует по времени).
 *
 * `extra` — сводки разговоров не-Claude CLI из ядра (этап 11, волна 3): транскрипта у них нет,
 * а список проектов телефона строится только отсюда — без них разговор qwen/opencode с телефона
 * не открыть. Сводка с id, который уже есть в транскриптах, не дублируется.
 *
 * `hidden` — id транскриптов, которые не разговоры человека (сеансы шагов задач ядра): проект
 * из одних таких не появляется вовсе.
 */
export function listProjects(
  projectsDir: string,
  extra: readonly ChatSummary[] = [],
  hidden: ReadonlySet<string> = new Set(),
): ProjectInfo[] {
  const byPath = new Map<string, ProjectInfo>();
  const own = readChats(projectsDir).filter((chat) => !hidden.has(chat.id));
  const chats =
    extra.length === 0
      ? own
      : [...own, ...extra.filter((e) => !own.some((o) => o.id === e.id))].sort((a, b) =>
          b.updatedAt.localeCompare(a.updatedAt),
        );

  for (const chat of chats) {
    const path = chat.projectPath;
    if (!path) continue;
    // Песочницы панели, временные черновики агента и служебные подкаталоги — не проекты.
    if (chat.isSandbox || isSandboxPath(path) || isNonProject(path)) continue;

    const key = normalizePath(path);
    let project = byPath.get(key);
    if (!project) {
      const copyOf = copyOfPath(path);
      project = {
        path,
        name: shortName(path),
        exists: existsSync(path),
        lastActivity: chat.updatedAt,
        chats: [],
        ...(copyOf ? { copyOf } : {}),
      };
      byPath.set(key, project);
    }

    project.chats.push({
      id: chat.id,
      title: chat.title,
      updatedAt: chat.updatedAt,
      messageCount: chat.messageCount,
      messageCountPartial: chat.messageCountPartial,
      isSandbox: chat.isSandbox,
    });
    if (chat.updatedAt > project.lastActivity) project.lastActivity = chat.updatedAt;
  }

  return [...byPath.values()].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
}
