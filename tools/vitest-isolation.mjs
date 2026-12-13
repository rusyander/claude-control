/**
 * Общий модульный кэш между файлами теста (`isolate: false`) — для vitest.config.ts пакетов.
 *
 * Изоляция каждого файла заново импортирует и преобразует всё дерево модулей: в наборе фронта на
 * это уходит больше времени, чем на сами тесты. Без изоляции поток прогона держит модули между
 * файлами, но тогда файл, который подменяет модули (`vi.mock` и родня) или сбрасывает реестр
 * модулей, отравил бы соседей — такие файлы находит `filesNeedingIsolation` и пакет гонит их
 * отдельным проектом С изоляцией. Остальное общее состояние (глобалы, таймеры, язык i18next,
 * process.env) возвращает граница проекта — свой `setupFiles` пакета перед каждым файлом.
 *
 * `AGENTDECK_VITEST_ISOLATE=1` возвращает полную изоляцию везде — выключатель на случай утечки
 * между файлами, которую граница не закрыла.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Вызовы, после которых модульный кэш потока становится чужим для соседнего файла. */
export const MODULE_REGISTRY_CALLS =
  /\bvi\s*\.\s*(?:mock|doMock|unmock|doUnmock|resetModules)\s*\(/;

/** Изоляция выключена только пока выключатель не поднят. */
export function sharedModulesAllowed(env = process.env) {
  return env.AGENTDECK_VITEST_ISOLATE !== '1';
}

/**
 * Файлы теста под `dir` (относительно `root`, через `/`), чей код трогает реестр модулей.
 * Читает исходники при загрузке конфига: новый файл с `vi.mock` попадает в изолированный проект
 * сам, список руками не ведётся.
 */
export function filesNeedingIsolation(root, dir = 'src') {
  const found = [];
  for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    const abs = join(entry.parentPath, entry.name);
    if (!MODULE_REGISTRY_CALLS.test(readFileSync(abs, 'utf8'))) continue;
    found.push(relative(root, abs).replace(/\\/g, '/'));
  }
  return found.sort();
}
