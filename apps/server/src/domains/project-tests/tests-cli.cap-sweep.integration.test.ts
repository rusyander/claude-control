import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { osTempRoots } from '../../routes/chat/human-only/throwaway-stand.ts';

/**
 * `tests-cli run`, снятый по пределу (`--case-timeout`): прогон уносится деревом (TerminateProcess
 * на Windows), и каталоги, что завели его проверки, они сами убрать уже не могут — в temp учётной
 * записи к 18.11 так набралось 403 каталога `cc-*`. После снятия CLI убирает помеченные каталоги
 * умерших хозяев (`tools/qa/stand-leftovers.mjs`), а не оставляет их следующему стенду.
 *
 * `CLI_SRC` — CLI под проверкой (прежний код для «красного до»).
 */
const REPO = resolve(__dirname, '../../../../..');
const CLI = process.env.CLI_SRC
  ? resolve(process.env.CLI_SRC)
  : join(REPO, 'tools', 'tests-cli.mjs');
const LEFTOVERS = pathToFileURL(join(REPO, 'tools', 'qa', 'stand-leftovers.mjs')).href;

/** Проверка, как стенд: заводит `cc-*` в своём temp, помечает собой и висит до снятия. */
const HANG = `import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { markOwner } = await import(${JSON.stringify(LEFTOVERS)});
const dir = join(tmpdir(), 'cc-capped-check');
mkdirSync(dir, { recursive: true });
markOwner(dir);
console.log('marked ' + dir);
setInterval(() => {}, 1000);
`;

let base = '';
let project = '';
let out = '';
let code: number | null = null;

beforeAll(() => {
  // Временная база — внутри temp учётной записи: только её `osTempBase()` и берёт за базу уборки.
  base = realpathSync.native(mkdtempSync(join(osTempRoots()[0]!, 'tests-cli-cap-')));
  project = join(base, 'project');
  mkdirSync(join(project, '.agent', 'tests'), { recursive: true });
  writeFileSync(join(project, 'package.json'), '{"private":true,"type":"module"}\n');
  writeFileSync(join(project, 'hang.mjs'), HANG);
  writeFileSync(
    join(project, '.agent', 'tests', 'g.tests.json'),
    JSON.stringify({
      id: 'g',
      cases: [
        {
          id: 'g-1',
          type: 'case',
          title: 'g-1',
          automation: { status: 'automated', file: 'hang.mjs' },
        },
      ],
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: base, TMP: base, TMPDIR: base };
  delete env.AGENTDECK_TEST_CASES;
  const result = spawnSync(
    process.execPath,
    [CLI, 'run', '--project', project, '--cmd', 'node hang.mjs', '--case-timeout', '0.1'],
    { cwd: project, encoding: 'utf8', timeout: 120_000, env },
  );
  code = result.status;
  out = `${result.stdout}${result.stderr}`;
}, 150_000);

afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

describe('tests-cli run stopped by its cap', () => {
  it('the dirs its killed checks marked are swept right after the stop', () => {
    expect(out, out).toContain('marked ');
    expect(code).not.toBe(0);
    expect(existsSync(join(base, 'cc-capped-check')), out).toBe(false);
    expect(readdirSync(base).filter((name) => name.startsWith('cc-'))).toEqual([]);
  });
});
