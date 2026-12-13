import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { toStatus } from '@agentdeck/contracts/test-format';
import { CLAUDE_TASKS } from '../adapters/claude/task-rule.ts';
import { gitlabActivity } from '../adapters/forge/gitlab-map.ts';
import { cursorToolName } from '../adapters/cursor/permission.ts';
import { fillGeminiInput, mapGeminiPermission } from '../adapters/gemini/permission.ts';
import { qwenRepoLayer } from '../adapters/qwen/repo-layer.ts';
import { TaskTracker } from '../adapters/sdk-stream/task-lines.ts';
import type { CheckRegistry, CheckRequest } from '@agentdeck/contracts/core/records';
import { matchRequest, scriptForm } from '../conductor/checks/match.ts';
import { stopReasonOf } from '../hop-host/gateway/dialect/dialect.ts';
import { responsesRequestToChat } from '../hop-host/gateway/responses-bridge/responses-bridge.ts';
import { unknownFeatures } from '../hop-host/features.ts';
import { runBridge } from '../mcp/main.ts';
import { toolStamp } from '../platform/tool-version.ts';
import { analyzeExec } from '../policy/permit/exec-argv.ts';
import { patternOperands } from '../policy/permit/exec-argv/pattern-operands.ts';
import { detectProfile } from '../verifier/profile/detect.ts';
import { testRunnerOf } from '../verifier/profile/ci/runner.ts';
import { PROJECT_FILE } from '../verifier/profile/project-file.ts';
import { REPOS, viewOf, type RepoFiles } from '../verifier/profile/__fixtures__/repos.ts';
import { schemeOfValue } from '../verifier/env/classify.ts';
import { mainPort } from '../verifier/services/recipe.ts';
import { aliasPublishes } from './publish-alias.ts';

/**
 * Класс ts-s-04: таблица-литерал, в которую ищут слово извне (команда модели, имя из ответа CLI,
 * файл проекта), отвечает на `__proto__`, `constructor`, `toString`… прототипом объекта, а не
 * «нет записи». Каждый вход ниже проходит ту же дорогу, что и в работе, со словом из прототипа.
 */

const WORDS = [
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
];

describe('lookups by an outside word never answer with Object.prototype', () => {
  it('permit judge: a prototype word as a command, wrapper, option or git verb is read without throwing', () => {
    for (const w of WORDS) {
      for (const line of [
        `${w} a b`,
        `x | ${w} a`,
        `command ${w} a`,
        `sudo ${w} a`,
        `git ${w} a`,
        `git -c ${w}=1 ${w}`,
        `grep --${w} a .`,
        `powershell -${w} x`,
      ])
        expect(() => analyzeExec(['git'], line), line).not.toThrow();
      expect(() => patternOperands(w, ['a', '-e', 'b']), w).not.toThrow();
      expect(patternOperands(w, ['a']).size, w).toBe(0);
    }
  });

  it('check matching: `npm <word>` and `pnpm <word>` stay as typed, a prototype word is no script alias', () => {
    const registryOf = (argv: string[]) =>
      ({
        units: {},
        machinery: [],
        rejected: [],
        checks: [{ id: 'c', unit: '.', argv }],
      }) as unknown as CheckRegistry;
    for (const w of WORDS) {
      const npm = matchRequest(
        { argv: ['npm', w], unit: '.' } as CheckRequest,
        registryOf(['npm', w]),
      );
      expect(npm.kind, w).toBe('entry');
      const pnpm = matchRequest(
        { argv: ['pnpm', w], unit: '.' } as CheckRequest,
        registryOf(['pnpm', 'run', w]),
      );
      expect(pnpm.kind, w).toBe('entry');
    }
  });

  it('CI runner detection: a prototype word is not a tool, a subcommand, a flag or a directory option', () => {
    for (const w of WORDS) {
      expect(() => testRunnerOf([w, 'test']), w).not.toThrow();
      expect(testRunnerOf([w, 'test'])).toBeNull();
      expect(() => testRunnerOf(['python', '-m', 'unittest', w, `--${w}=x`, w]), w).not.toThrow();
    }
  });

  it('adapter and forge words: a prototype word maps to nothing', () => {
    for (const w of WORDS) {
      expect(gitlabActivity({ action_name: w }), w).toBeUndefined();
      expect(cursorToolName({ kind: w, title: 't' }), w).toBe('t');
      expect(unknownFeatures([`driver:${w}`]), w).toEqual([`driver:${w}`]);
      expect(toStatus(w), w).toBe('unknown');
    }
  });

  it('git alias chain: a prototype word as the alias name does not publish', () => {
    for (const w of WORDS) expect(aliasPublishes(w, {}), w).toBe(false);
    expect(aliasPublishes('pp', { pp: 'push' })).toBe(true);
  });

  it('service scheme and default port: a prototype word as protocol is no scheme', () => {
    for (const w of WORDS) {
      expect(schemeOfValue(`${w}://h/db`), w).toBeUndefined();
      expect(
        mainPort({
          name: 'n',
          source: 'recipe',
          image: 'i',
          ports: [],
          env: {},
          scheme: w as never,
        }),
        w,
      ).toBeNull();
    }
  });

  it('permit judge: a prototype word is an ordinary word — the verdict equals the one for a plain word', () => {
    const shape = (line: string, word: string): string =>
      JSON.stringify(analyzeExec(['git'], line.replaceAll('@@', word)))
        .replaceAll(word, 'zzz')
        .replaceAll(word.toLowerCase(), 'zzz');
    for (const w of WORDS) {
      for (const line of [
        'foo @@',
        'foo @@ push',
        '@@ a b',
        'sudo @@ a',
        'env @@ a',
        'x | @@ a',
        'git @@ a',
        'powershell -@@ x',
        'pwsh -@@ git push',
        'grep @@ file',
      ]) {
        // `-__proto__` не параметр PowerShell (после дефиса нужна буква) — слово там позиционное.
        if (w === '__proto__' && line.includes('-@@')) continue;
        expect(shape(line, w), `${line} / ${w}`).toBe(shape(line, 'zzz'));
      }
    }
  });

  it('script forms: `npm <word>` and `pnpm <word>` are no script alias for a prototype word', () => {
    for (const w of WORDS) {
      expect(scriptForm(['npm', w]), w).toEqual(['npm', w]);
      expect(scriptForm(['pnpm', w]), w).toEqual(['pnpm', 'run', w]);
    }
  });

  it('CI: a `discover` positional that is a prototype word is not a flag; such a command word is no directory-flag tool', () => {
    for (const w of WORDS) {
      // Узкого прогона нет; вывод разбирается формой unittest (F5); слово — каталог discover, не
      // флаг: повтора по имени нет, причина называет это слово каталогом (F9).
      expect(testRunnerOf(['python', '-m', 'unittest', 'discover', w, '.']), w).toEqual({
        report: 'unittest',
        noRetry: `unittest discover top dir ${w} is not the working dir: test ids do not import from it, no retry by name`,
      });
      const view = viewOf({
        ...(REPOS.go as RepoFiles),
        '.github/workflows/ci.yml': `jobs:\n  ci:\n    steps:\n      - run: ${w} a b\n`,
      });
      expect(() => detectProfile(view, { os: 'linux' }), w).not.toThrow();
    }
  });

  it('adapters: a prototype word as task type, task phase, end status or tool name maps to nothing', () => {
    for (const w of WORDS) {
      expect(CLAUDE_TASKS.read({ type: 'system', subtype: w, task_id: 't' }), w).toBeNull();
      expect(
        CLAUDE_TASKS.read({
          type: 'system',
          subtype: 'task_started',
          task_id: 't',
          tool_use_id: 'u',
          task_type: w,
        }),
        w,
      ).toMatchObject({ kind: 'other', typeName: w });
      for (const [type, how] of [
        ['local_agent', 'agent.ended'],
        ['local_bash', 'bg.ended'],
      ] as const) {
        const tracker = new TaskTracker(CLAUDE_TASKS);
        tracker.call('u', 'Task', { run_in_background: true }, null);
        tracker.line({
          type: 'system',
          subtype: 'task_started',
          task_id: 't',
          tool_use_id: 'u',
          task_type: type,
          is_backgrounded: true,
        });
        const ended = tracker.line({
          type: 'system',
          subtype: 'task_notification',
          task_id: 't',
          tool_use_id: 'u',
          status: w,
        });
        expect(
          ended.find((e) => e.type === how),
          `${type} / ${w}`,
        ).toMatchObject({ how: 'lost' });
      }
      expect(
        fillGeminiInput({ toolCallId: `${w}__1`, title: 't', locations: [{ path: '/x' }] }),
        w,
      ).toBeNull();
      expect(
        mapGeminiPermission({ tool: w, input: { prompt: 'p', file_path: '/x' } }, 'linux'),
        w,
      ).not.toMatchObject({
        action: 'net',
      });
    }
  });

  it('gateway, tool stamp, qwen settings and bridge launcher: a prototype word is an unknown word', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'own-sweep-'));
    try {
      mkdirSync(join(dir, '.qwen'));
      writeFileSync(join(dir, '.qwen', 'settings.json'), JSON.stringify({ constructor: { a: 1 } }));
      expect(qwenRepoLayer(dir, dir).unheld).toContain('constructor');
      for (const w of WORDS) {
        expect(stopReasonOf(w, 0), w).toBe('end_turn');
        const bridged = responsesRequestToChat({
          model: 'm',
          input: [{ type: 'message', role: w, content: 'x' }],
        });
        expect(JSON.stringify(bridged), w).toContain(`role:${w}`);
        expect(toolStamp(w, dir, {}), w).toEqual({ value: 'absent' });
        const written: string[] = [];
        const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
          written.push(String(chunk));
          return true;
        });
        try {
          expect(await runBridge(w), w).toBe(2);
        } finally {
          spy.mockRestore();
        }
        expect(written.join(''), w).toContain('unknown bridge');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('project file: a unit named like a prototype member is added, and it is a unit when consumed', () => {
    const registry = (units: unknown) =>
      detectProfile(
        viewOf({
          ...(REPOS.go as RepoFiles),
          [PROJECT_FILE]: JSON.stringify({ v: 1, units }),
        }),
        { os: 'linux' },
      ).registry;
    for (const w of ['constructor', 'toString', 'valueOf']) {
      const added = registry({ [w]: { paths: ['lib/'], consumes: [] } });
      expect(added.units[w], w).toEqual({ paths: ['lib/'], consumes: [] });
      expect(added.rejected, w).toEqual([]);
      const dangling = registry({ a: { paths: ['a/'], consumes: [w] } });
      expect(dangling.units.a?.consumes, w).toEqual([]);
      expect(
        dangling.rejected.map((r) => r.why),
        w,
      ).toEqual([`no unit ${w}`]);
    }
  });
});
