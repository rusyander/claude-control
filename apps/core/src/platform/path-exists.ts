import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Есть ли такой путь внутри каталога копии. Ввод-вывод ядра живёт только в `platform/` (depcruise
 * `core-io-only-in-platform`); сверка `scope` инструмента модели с диском ходит сюда.
 */
export function existsInside(dir: string, relative: string): boolean {
  return existsSync(resolve(dir, relative));
}
