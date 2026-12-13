import { join } from 'node:path';
import { readCopyText } from '../../../platform/copy-fs.ts';
import { realExistingPrefix } from '../../../platform/links.ts';
import { isAbsolutePath, isInside } from '../../../platform/paths.ts';
import { listDir, pathExists } from '../../../platform/safe-io/files.ts';
import { stripBom } from './common.ts';
import type { KindCheckInput, KindRiskRule } from './kinds.types.ts';

/**
 * Вход класса вида работы над копией на диске: чтение — через платформу (классы своего ввода-вывода
 * не держат). Путь вне корня копии (`..`, `\`-ссылка документа на Windows, абсолютный) не читается
 * и «не существует»; так же путь, что через ссылку или соединение каталогов ведёт из копии наружу:
ответ класса не должен рассказывать о том, что лежит рядом с копией. Метка
 * порядка байтов снимается здесь, один раз.
 */
export function copyKindInput(
  root: string,
  changed: readonly string[],
  riskOf?: (path: string) => readonly KindRiskRule[],
  base?: KindCheckInput['base'],
): KindCheckInput {
  const inside = (path: string): string | null => {
    if (path.includes('\0') || isAbsolutePath(path)) return null;
    const full = join(root, path);
    if (!isInside(root, full)) return null;
    // Каталог-ссылка внутри копии ведёт наружу: лексически путь внутри, а читается чужое дерево (F-04).
    const realRoot = realExistingPrefix(root);
    const real = realExistingPrefix(full);
    if (!('real' in realRoot) || !('real' in real) || !isInside(realRoot.real, real.real)) {
      return null;
    }
    return full;
  };
  return {
    changed,
    read: (path) => {
      const full = inside(path);
      const text = full === null ? undefined : readCopyText(full);
      return text === undefined ? null : stripBom(text);
    },
    exists: (path) => {
      const full = inside(path);
      return full !== null && pathExists(full);
    },
    list: (dir) => {
      const full = inside(dir);
      if (full === null) return null;
      const got = listDir(full);
      return 'value' in got ? got.value : null;
    },
    ...(riskOf ? { riskOf } : {}),
    ...(base ? { base } : {}),
  };
}
