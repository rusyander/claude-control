import { describe, expect, it } from 'vitest';
import { parseHistory } from './history.ts';
import { parseMergeTree } from './merge-tree.ts';

/**
 * Построчные списки имён из git (`log --name-only`, `merge-tree --name-only`) git отдаёт в C-кавычках,
 * когда в имени TAB, кавычка, обратная черта или управляющий знак: имя из списка — сырое.
 */

const OID = 'a'.repeat(40);

describe('platform/git: C-quoted names in line lists', () => {
  it('parseHistory returns raw file names', () => {
    const out = [`@@agentdeck-commit ${OID}`, '"src/conf\\tig.ts"', 'src/plain.ts', ''].join('\n');
    expect(parseHistory(out)).toEqual([{ sha: OID, files: ['src/conf\tig.ts', 'src/plain.ts'] }]);
  });

  it('parseMergeTree returns raw conflict file names', () => {
    const out = [OID, '"src/q\\"uote.ts"', 'src/plain.ts', '', ''].join('\n');
    expect(parseMergeTree(1, out)).toEqual({
      kind: 'conflict',
      tree: OID,
      files: ['src/q"uote.ts', 'src/plain.ts'],
    });
  });
});
