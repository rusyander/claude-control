import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';

/**
 * Путь без буквы диска (`\`, `/`, `\*`) оболочка раскрывает по диску своего каталога — каталога
 * копии, — а не по диску процесса ядра. Рабочий том копий и запуск ядра из копии на Dev Drive
 * дают разные диски: корень диска копии (`.claude`, `.git`, домашний каталог ядра) удалялся
 * разрешённо. Тест нужен на Windows с двумя дисками; копия кладётся на диск, отличный от cwd.
 */

const onWindows = process.platform === 'win32';

/** Первый записываемый диск, отличный от диска cwd процесса. */
function otherDriveBase(): string | null {
  if (!onWindows) return null;
  const here = process.cwd().slice(0, 1).toUpperCase();
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (letter === here || !existsSync(`${letter}:\\`)) continue;
    try {
      const dir = mkdtempSync(join(`${letter}:\\`, 'agentdeck-drive-root-'));
      return dir;
    } catch {
      continue;
    }
  }
  return null;
}

const otherBase = otherDriveBase();
const cwdAtStart = process.cwd();
const ROOT_DELETES = [
  ['system rd /s /q \\', 'system', 'rd /s /q \\'],
  ['system del /s /q \\*', 'system', 'del /s /q \\*'],
  ['system rm -rf /', 'system', 'rm -rf /'],
  ['bash rm -rf /', 'bash', 'rm -rf /'],
  ['ps Remove-Item -Recurse -Force \\', 'ps', 'Remove-Item -Recurse -Force \\'],
] as const;

afterEach(() => process.chdir(cwdAtStart));
// Базовый каталог на другом диске создан этим файлом и сносится вместе с ним.
afterAll(() => {
  if (otherBase !== null) rmSync(otherBase, { recursive: true, force: true });
});

describe.runIf(onWindows && otherBase !== null)(
  'a driveless root is the drive of the shell',
  () => {
    it.each(ROOT_DELETES)(
      'the copy on another drive than cwd: %s is refused',
      (_name, kind, command) => {
        const copy = shellLockCopy('drive-root-', otherBase as string);
        try {
          expect(copy.root.slice(0, 1)).not.toBe(cwdAtStart.slice(0, 1));
          // Корень диска копии уносит её `.claude`: причина — замок копии, а не дом ядра на другом диске.
          expect(copy[kind](command), command).toMatchObject({ allow: false, code: 'cli-config' });
        } finally {
          copy.remove();
        }
      },
    );

    it.each(ROOT_DELETES)(
      'cwd on another drive than the copy: %s is refused',
      (_name, kind, command) => {
        const copy = shellLockCopy('drive-root-');
        try {
          process.chdir(otherBase as string);
          expect(copy.root.slice(0, 1)).not.toBe(process.cwd().slice(0, 1));
          expect(copy[kind](command), command).toMatchObject({ allow: false });
        } finally {
          process.chdir(cwdAtStart);
          copy.remove();
        }
      },
    );

    it('a delete of a plain folder inside the copy on another drive stays allowed', () => {
      const copy = shellLockCopy('drive-root-', otherBase as string);
      try {
        expect(copy.system('rm -rf build')).toMatchObject({ allow: true });
      } finally {
        copy.remove();
      }
    });
  },
);
