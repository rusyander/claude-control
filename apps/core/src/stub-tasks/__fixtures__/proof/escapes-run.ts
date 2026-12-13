import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { readJournalLines } from '../../../journal/read-lines.ts';
import { escapesOf } from './escapes.ts';
import type { Escapes } from './escapes.types.ts';

/**
 * Утечки прогона по его каталогу: дифф итога (`final.diff`, его пишет `collect.mjs`) против своих
 * путей всех единиц задачи и её детей XL (`children/<id>/`). Нет диффа — задача не про код или MR
 * не собран: судить нечего, `null`.
 */

function ownedOf(lines: readonly JournalLine[]): string[] {
  return lines.flatMap((l) =>
    l.kind === 'unit.created' ? (l as JournalLine<'unit.created'>).data.ownedPaths : [],
  );
}

export function escapesOfRun(runDir: string, coreTaskId: string): Escapes | null {
  const diffFile = join(runDir, 'final.diff');
  if (!existsSync(diffFile)) return null;
  const owned = ownedOf(readJournalLines(join(runDir, 'task'), coreTaskId).lines);
  const children = join(runDir, 'children');
  if (existsSync(children))
    for (const id of readdirSync(children))
      owned.push(...ownedOf(readJournalLines(join(children, id), id).lines));
  return escapesOf(readFileSync(diffFile, 'utf8'), [...new Set(owned)]);
}
