import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Пакет починки в репозитории — источник копии. */
const PACKAGE = fileURLToPath(new URL('../../../../../packages/fs-repair/', import.meta.url));

/** Ровно то, что грузит `@agentdeck/fs-repair/install`. */
const FILES = ['package.json', 'src/install.mjs', 'src/rm-sync.mjs'];

/**
 * Одноразовый корень проверок dev-сторожа повторяет раскладку репозитория, а `dev-watch.mjs`
 * первым импортирует `@agentdeck/fs-repair/install`: без пакета в `node_modules` корня процесс
 * падает ERR_MODULE_NOT_FOUND до первой строки сторожа. Копия, не ссылка: уборка корня
 * рекурсивным `rmSync` не должна дойти до исходников пакета через junction.
 */
export function seedFsRepair(root: string): void {
  const into = join(root, 'node_modules', '@agentdeck', 'fs-repair');
  mkdirSync(join(into, 'src'), { recursive: true });
  for (const file of FILES) cpSync(join(PACKAGE, file), join(into, file));
}
