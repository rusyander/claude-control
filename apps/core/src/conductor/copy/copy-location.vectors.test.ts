import { createRequire } from 'node:module';
import { logicalCopyPath, mirroredHolder } from '@agentdeck/contracts/copy-location';
import { describe, expect, it } from 'vitest';
import { copyDirFor } from './location.ts';

/**
 * Общие векторы расположения копий (S5/S6): ядро кладёт копию в зеркальный каталог под корнем
 * тома, панель и телефон узнают её по тем же векторам (`logicalCopyPath`). Векторы — один JSON в
 * contracts; серверный тест читает тот же файл, расхождение половин краснит обе. Рабочий том есть
 * только в Windows: векторы — пути Windows, чистые строки проверяются на любой машине, а сверка с
 * `copyDirFor` (пути ОС) — только в Windows.
 */

interface Vectors {
  mirroredHolder: { main: string; root: string; out: string | null }[];
  logicalCopyPath: { path: string; root: string; out: string }[];
  roundTrip: { main: string; root: string; dir: string; sibling: string }[];
}

const vectors = createRequire(import.meta.url)(
  '@agentdeck/contracts/copy-location.vectors.json',
) as Vectors;

describe('copy location vectors', () => {
  it.each(vectors.mirroredHolder.map((v) => [`${v.main} @ ${v.root}`, v] as const))(
    'mirroredHolder %s',
    (_name, v) => {
      expect(mirroredHolder(v.main, v.root)).toBe(v.out);
    },
  );

  it.each(vectors.logicalCopyPath.map((v) => [`${v.path} @ ${v.root}`, v] as const))(
    'logicalCopyPath %s',
    (_name, v) => {
      expect(logicalCopyPath(v.path, v.root)).toBe(v.out);
    },
  );

  it.each(vectors.roundTrip.map((v) => [v.main, v] as const))(
    'round trip: the copy under the volume reads back as the sibling copy (%s)',
    (_name, v) => {
      const holder = mirroredHolder(v.main, v.root);
      if (holder === null) throw new Error('vector must mirror');
      const placed = `${holder}\\${v.dir}`;
      expect(logicalCopyPath(placed, v.root)).toBe(v.sibling);
      // Сосед уже снаружи тома — читается как есть.
      expect(logicalCopyPath(v.sibling, v.root)).toBe(v.sibling);
    },
  );

  it.runIf(process.platform === 'win32')(
    'a copy the core lays under the volume reads back as the copy it would lay beside the repo',
    () => {
      for (const v of vectors.roundTrip) {
        const holder = mirroredHolder(v.main, v.root);
        if (holder === null) throw new Error('vector must mirror');
        const placed = copyDirFor(v.main, 'agentdeck/fix-x', holder);
        expect(placed).not.toBe(copyDirFor(v.main, 'agentdeck/fix-x'));
        expect(logicalCopyPath(placed, v.root)).toBe(copyDirFor(v.main, 'agentdeck/fix-x'));
      }
    },
  );
});
