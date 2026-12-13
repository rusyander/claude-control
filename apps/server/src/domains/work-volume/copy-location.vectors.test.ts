import { createRequire } from 'node:module';
import { logicalCopyPath, mirroredHolder } from '@agentdeck/contracts/copy-location';
import { describe, expect, it } from 'vitest';
import { copyOfPath } from '../chat/ChatProjects/ChatProjects.ts';
import { matchesProject } from '../group-activation/group-activation.ts';
import { worktreeDirFor } from '../project-git/worktrees.ts';

/**
 * Те же векторы расположения копий, что читает ядро (`conductor/copy/copy-location.vectors.test.ts`):
 * копия, которую панель кладёт на том (`worktreeDirFor` с каталогом тома), читается обратно как
 * соседняя копия — и узнаётся своим проектом в привязке групп и в списке проектов телефона.
 * Рабочий том есть только в Windows: чистые строки векторов проверяются везде, раскладка панели
 * (`worktreeDirFor` — пути ОС) — только в Windows.
 */

interface Vectors {
  mirroredHolder: { main: string; root: string; out: string | null }[];
  logicalCopyPath: { path: string; root: string; out: string }[];
  roundTrip: { main: string; root: string; dir: string; sibling: string }[];
}

const vectors = createRequire(import.meta.url)(
  '@agentdeck/contracts/copy-location.vectors.json',
) as Vectors;
const onWindows = process.platform === 'win32';

describe('copy location vectors (server half)', () => {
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

  it('there are round-trip vectors (otherwise the tests below prove nothing)', () => {
    expect(vectors.roundTrip.length).toBeGreaterThan(0);
  });

  it.runIf(onWindows).each(vectors.roundTrip.map((v) => [v.main, v] as const))(
    'a panel copy placed on the volume for %s reads back as its sibling copy',
    (_name, v) => {
      const holder = mirroredHolder(v.main, v.root) ?? undefined;
      const placed = worktreeDirFor(v.main, v.dir, holder);
      expect(placed).not.toBe(worktreeDirFor(v.main, v.dir, undefined));
      expect(logicalCopyPath(placed, v.root)).toBe(worktreeDirFor(v.main, v.dir, undefined));
    },
  );

  it.runIf(onWindows).each(vectors.roundTrip.map((v) => [v.main, v] as const))(
    'group binding and the phone project list know a volume copy of %s as its project',
    (_name, v) => {
      const placed = worktreeDirFor(v.main, v.dir, mirroredHolder(v.main, v.root) ?? undefined);
      const logical = (p: string) => logicalCopyPath(p, v.root);
      expect(matchesProject(v.main, placed, logical)).toBe(true);
      expect(matchesProject(v.main, `${placed}\\src`, logical)).toBe(true);
      // Without the volume root the same path is a stranger: the logical reading is what binds it.
      expect(matchesProject(v.main, placed, (p) => p)).toBe(false);
      const copyOf = copyOfPath(placed, logical);
      expect(copyOf).toEqual({ main: v.main.replace(/\\/g, '/'), copy: v.dir });
      expect(copyOfPath(placed, (p) => p)).not.toEqual(copyOf);
    },
  );
});
