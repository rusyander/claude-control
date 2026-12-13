import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { pathKey } from '../../platform/paths.ts';
import { claudeHumanWrites, RESULT_SETTLE_MS } from './human-writes.ts';

/**
 * Правка слоя самим человеком — по его разговорам Claude Code (настоящие файлы во временном
 * хранилище, формат строк как у CLI: вызов `tool_use` в строке `assistant`, результат
 * `tool_result` в строке `user`). Доказывает только успешный результат записи внутри окна
 * в разговоре не ядра; чужой путь, ошибка, время вне окна и разговор ядра — нет.
 */

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const SINCE = Date.parse('2026-11-10T17:08:30.000Z');
const UNTIL = Date.parse('2026-11-10T17:14:30.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function home() {
  const root = mkdtempSync(join(tmpdir(), 'agentdeck-human-writes-'));
  temps.push(root);
  const store = join(root, 'projects');
  const layer = join(root, 'skills');
  mkdirSync(store);
  return {
    root,
    store,
    skill: join(layer, 'skill-map', 'SKILL.md'),
    other: join(layer, 'other.md'),
    settings: join(root, 'settings.json'),
  };
}

let seq = 0;
/** Пара строк разговора: вызов записи и его результат. */
function pair(
  sessionId: string,
  name: string,
  input: Record<string, unknown>,
  useAt: number,
  resultAt: number,
  isError?: boolean,
): string {
  seq += 1;
  const id = `toolu_${seq}`;
  const use = {
    type: 'assistant',
    sessionId,
    timestamp: iso(useAt),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  };
  const result = {
    type: 'user',
    sessionId,
    timestamp: iso(resultAt),
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: 'ok',
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
  };
  return `${JSON.stringify(use)}\n${JSON.stringify(result)}\n`;
}

function filler(sessionId: string, at: number, bytes: number): string {
  const row = JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp: iso(at),
    message: { role: 'assistant', content: [{ type: 'text', text: 'ы'.repeat(500) }] },
  });
  return `${row}\n`.repeat(Math.ceil(bytes / (row.length + 1)));
}

/** Кусок чтения хвоста в `human-writes.ts` (1 МиБ): граница куска ставится точно. */
const CHUNK = 1024 * 1024;

/** Одна строка ровно в `bytes` байт (ASCII). */
function pad(sessionId: string, at: number, bytes: number): string {
  const head = JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp: iso(at),
    message: { role: 'assistant', content: [{ type: 'text', text: '' }] },
  });
  return `${head.replace('"text":""', `"text":"${'x'.repeat(bytes - head.length - 1)}"`)}\n`;
}

const query = (paths: string[], exclude: string[] = []) => ({
  since: SINCE,
  until: UNTIL,
  paths,
  exclude: new Set(exclude),
});

describe('claude: the human’s own layer edits in the step window, from their transcripts', () => {
  it('a successful Edit, Write or NotebookEdit of a finding path inside the window is the human’s; a subagent transcript counts', () => {
    const h = home();
    const project = join(h.store, 'c--work-acme');
    mkdirSync(join(project, 'human-1', 'subagents'), { recursive: true });
    // Вызов ждал разрешения до начала окна, результат — внутри: правка внутри окна.
    writeFileSync(
      join(project, 'human-1.jsonl'),
      pair('human-1', 'Edit', { file_path: h.skill }, SINCE - 120_000, SINCE + 60_000),
    );
    writeFileSync(
      join(project, 'human-1', 'subagents', 'agent-a1.jsonl'),
      pair('human-1', 'NotebookEdit', { notebook_path: h.other }, SINCE + 1000, SINCE + 2000),
    );
    expect(claudeHumanWrites(h.store, query([h.skill, h.other]))).toEqual({
      value: [pathKey(h.skill), pathKey(h.other)].sort(),
    });
  });

  it('a failed write, a result outside the window, a read, another path, a core conversation and an old transcript prove nothing', () => {
    const h = home();
    const project = join(h.store, 'p');
    mkdirSync(project);
    writeFileSync(
      join(project, 'human-2.jsonl'),
      [
        pair('human-2', 'Edit', { file_path: h.skill }, SINCE + 1000, SINCE + 2000, true),
        pair('human-2', 'Write', { file_path: h.skill }, SINCE - 5000, SINCE - 1000),
        pair('human-2', 'Write', { file_path: h.skill }, UNTIL + 1000, UNTIL + 2000),
        pair('human-2', 'Read', { file_path: h.skill }, SINCE + 1000, SINCE + 2000),
        pair('human-2', 'Write', { file_path: h.other }, SINCE + 1000, SINCE + 2000),
      ].join(''),
    );
    writeFileSync(
      join(project, 'core-session.jsonl'),
      pair('core-session', 'Edit', { file_path: h.skill }, SINCE + 1000, SINCE + 2000),
    );
    const old = join(project, 'human-old.jsonl');
    writeFileSync(
      old,
      pair('human-old', 'Edit', { file_path: h.skill }, SINCE + 1000, SINCE + 2000),
    );
    const before = new Date(SINCE - 60_000);
    utimesSync(old, before, before);
    expect(claudeHumanWrites(h.store, query([h.skill], ['core-session']))).toEqual({ value: [] });
    // Тот же разговор ядра без исключения — запись нашлась бы: исключение и держит.
    expect(claudeHumanWrites(h.store, query([h.skill]))).toEqual({ value: [pathKey(h.skill)] });
  });

  it('the tail is read back in chunks across a cut row: a write far from the file end is found; no store is no evidence, not an error', () => {
    const h = home();
    const project = join(h.store, 'big');
    mkdirSync(project);
    const file = join(project, 'human-3.jsonl');
    writeFileSync(file, filler('human-3', SINCE - 3_600_000, 300_000));
    appendFileSync(
      file,
      pair('human-3', 'Edit', { file_path: h.skill }, SINCE + 1000, SINCE + 1500),
    );
    // Больше трёх кусков чтения после записи — строки внутри окна, чтение идёт дальше назад.
    appendFileSync(file, filler('human-3', SINCE + 2000, 3_300_000));
    expect(claudeHumanWrites(h.store, query([h.skill]))).toEqual({ value: [pathKey(h.skill)] });
    // Граница куска (1 МиБ от конца) режет строку вызова пополам: её хвост переносится в
    // следующий кусок — без переноса вызов потерян и запись не доказана.
    const lines = pair('human-4', 'Write', { file_path: h.other }, SINCE + 1000, SINCE + 1500);
    const [use = 0, result = 0] = lines
      .split('\n')
      .slice(0, 2)
      .map((l) => Buffer.byteLength(`${l}\n`));
    const tail = pad('human-4', SINCE + 2000, CHUNK - result - Math.floor(use / 2));
    expect(Buffer.byteLength(tail)).toBe(CHUNK - result - Math.floor(use / 2));
    writeFileSync(
      join(project, 'human-4.jsonl'),
      filler('human-4', SINCE - 3_600_000, 10_000) + lines + tail,
    );
    expect(claudeHumanWrites(h.store, query([h.other]))).toEqual({ value: [pathKey(h.other)] });
    expect(claudeHumanWrites(join(h.store, 'absent'), query([h.skill]))).toEqual({ value: [] });
    expect(claudeHumanWrites(h.store, query([]))).toEqual({ value: [] });
  });

  it('a shell command of the human naming a finding path, or running a script the same conversation wrote that names it, inside the window is the human’s', () => {
    // Прогон этапа 13 (be-m-01): параллельная сессия владельца правила свой навык скриптом —
    // Write скрипта в черновик, затем Bash `node <скрипт>`; путь навыка — в тексте скрипта
    // относительно каталога конфигурации. Единица задачи встала на `protected-root`.
    const h = home();
    const project = join(h.store, 'c--work-other');
    mkdirSync(project);
    const script = join(h.root, 'scratch', 'cap999.mjs');
    const scriptBody = [
      "const H = process.env.USERPROFILE + '/.claude/';",
      "edit(H + 'skills/skill-map/SKILL.md', '100', '999');",
    ].join('\n');
    writeFileSync(
      join(project, 'human-5.jsonl'),
      [
        pair(
          'human-5',
          'Write',
          { file_path: script, content: scriptBody },
          SINCE + 500,
          SINCE + 600,
        ),
        pair(
          'human-5',
          'Bash',
          { command: `cd ~/.claude && node "${script.replaceAll('\\', '/')}"` },
          SINCE + 1000,
          SINCE + 2000,
        ),
        // Команда сама называет путь (разделители Windows, абсолютный путь).
        pair(
          'human-5',
          'PowerShell',
          { command: `Set-Content '${h.other}' 'x'` },
          SINCE + 3000,
          SINCE + 3100,
        ),
        // Файл верхнего уровня каталога — только с именем каталога: голое `settings.json` ничьё.
        pair(
          'human-5',
          'Bash',
          { command: `jq . settings.json > s && mv s settings.json` },
          SINCE + 4000,
          SINCE + 4100,
        ),
      ].join(''),
    );
    expect(claudeHumanWrites(h.store, query([h.skill, h.other, h.settings]))).toEqual({
      value: [pathKey(h.skill), pathKey(h.other)].sort(),
    });
    writeFileSync(
      join(project, 'human-6.jsonl'),
      pair(
        'human-6',
        'Bash',
        { command: `node tools/fix.mjs ${basename(h.root)}/settings.json` },
        SINCE + 1000,
        SINCE + 1100,
      ),
    );
    expect(claudeHumanWrites(h.store, query([h.settings]))).toEqual({
      value: [pathKey(h.settings)],
    });
  });

  it('a shell command naming another file, a script it does not run, a failed or out-of-window run and a core conversation prove nothing', () => {
    const h = home();
    const project = join(h.store, 'p');
    mkdirSync(project);
    const named = join(h.root, 'scratch', 'named.mjs');
    const silent = join(h.root, 'scratch', 'silent.mjs');
    writeFileSync(
      join(project, 'human-7.jsonl'),
      [
        // Скрипт называет путь, но команда его не запускает; запущенный скрипт пути не называет.
        pair(
          'human-7',
          'Write',
          { file_path: silent, content: "edit('skills/skill-map/SKILL.md')" },
          SINCE + 100,
          SINCE + 200,
        ),
        pair(
          'human-7',
          'Write',
          { file_path: named, content: "edit('skills/other.md')" },
          SINCE + 100,
          SINCE + 200,
        ),
        pair('human-7', 'Bash', { command: 'node scratch/named.mjs' }, SINCE + 1000, SINCE + 1100),
        // Другой файл с тем же началом имени и путь внутри чужого каталога.
        pair(
          'human-7',
          'Bash',
          { command: 'cp skills/skill-map/SKILL.md.bak /tmp/x' },
          SINCE + 1000,
          SINCE + 1100,
        ),
        pair(
          'human-7',
          'Bash',
          { command: 'cat myskills/skill-map/SKILL.md' },
          SINCE + 1000,
          SINCE + 1100,
        ),
        // Отказ или ненулевой выход, и запуск вне окна.
        pair(
          'human-7',
          'Bash',
          { command: 'rm skills/skill-map/SKILL.md' },
          SINCE + 1000,
          SINCE + 1100,
          true,
        ),
        pair(
          'human-7',
          'Bash',
          { command: 'touch skills/skill-map/SKILL.md' },
          UNTIL + 1000,
          UNTIL + 1100,
        ),
      ].join(''),
    );
    writeFileSync(
      join(project, 'core-session.jsonl'),
      pair(
        'core-session',
        'Bash',
        { command: 'touch skills/skill-map/SKILL.md' },
        SINCE + 1000,
        SINCE + 1100,
      ),
    );
    expect(claudeHumanWrites(h.store, query([h.skill], ['core-session']))).toEqual({ value: [] });
  });

  it('a write started in the window whose result is stamped a little after its end is the human’s (the tool stamps the result when it finishes); a start after the end, a result past the settle, a failure and a start before the window do not count', () => {
    // Прогон be-m-02: Edit начат в 14,23 с, результат 15,27 с, а `until` взят около 14,5 с —
    // файл уже изменён, снимок «после» его видел, но штамп результата позже конца окна.
    const h = home();
    const project = join(h.store, 'p');
    mkdirSync(project);
    const files = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => join(h.root, 'skills', 'x', `${n}.md`));
    const [late, atEdge, started, pastSettle, failed, before] = files as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    writeFileSync(
      join(project, 'human-8.jsonl'),
      [
        pair('human-8', 'Edit', { file_path: late }, UNTIL - 100, UNTIL + 1000),
        pair('human-8', 'Edit', { file_path: atEdge }, UNTIL, UNTIL + RESULT_SETTLE_MS),
        pair('human-8', 'Edit', { file_path: started }, UNTIL + 1, UNTIL + 1000),
        pair(
          'human-8',
          'Edit',
          { file_path: pastSettle },
          UNTIL - 100,
          UNTIL + RESULT_SETTLE_MS + 1,
        ),
        pair('human-8', 'Edit', { file_path: failed }, UNTIL - 100, UNTIL + 1000, true),
        pair('human-8', 'Edit', { file_path: before }, SINCE - 5000, SINCE - 1000),
      ].join(''),
    );
    expect(claudeHumanWrites(h.store, query(files))).toEqual({
      value: [pathKey(late), pathKey(atEdge)].sort(),
    });
    // Строка без времени вызова судится по штампу результата, как раньше: позже `until` — не в счёт.
    const bare = join(project, 'human-9.jsonl');
    const row = (type: string, content: unknown, stamp?: number) =>
      JSON.stringify({
        type,
        sessionId: 'human-9',
        ...(stamp === undefined ? {} : { timestamp: iso(stamp) }),
        message: { content },
      });
    writeFileSync(
      bare,
      [
        row('assistant', [
          { type: 'tool_use', id: 'n1', name: 'Edit', input: { file_path: late } },
        ]),
        row('user', [{ type: 'tool_result', tool_use_id: 'n1', content: 'ok' }], UNTIL + 1000),
        row('assistant', [
          { type: 'tool_use', id: 'n2', name: 'Edit', input: { file_path: started } },
        ]),
        row('user', [{ type: 'tool_result', tool_use_id: 'n2', content: 'ok' }], UNTIL - 1000),
      ].join('\n') + '\n',
    );
    rmSync(join(project, 'human-8.jsonl'));
    expect(claudeHumanWrites(h.store, query([late, started]))).toEqual({
      value: [pathKey(started)],
    });
  });

  it('a shell loop that builds the file paths from variables is the human’s when it names the file’s directory and the file’s name as whole words; a name alone, another directory, a short common word, a top-level config file, a failure and a core conversation prove nothing', () => {
    // Прогон be-m-02: `S=…; D=<конфиг>/skills/x/references; for f in flutter-structure …;
    // do cp "$S/$f.md" "$D/$f.md"; done` — ни одного полного пути в команде нет.
    const h = home();
    const project = join(h.store, 'p');
    mkdirSync(project);
    const dir = join(h.root, 'skills', 'x', 'references');
    // `ui-kit` и `ui_kit` короче восьми, но с `-` / `_`; `overview` без них, но ровно восемь знаков.
    const stems = [
      'flutter-structure',
      'flutter-state',
      'flutter_tests',
      'ui-kit',
      'ui_kit',
      'overview',
    ];
    const found = stems.map((s) => join(dir, `${s}.md`));
    const loop = (d: string, names: string[]) =>
      `S=/tmp/draft; D=${d.replaceAll('\\', '/')}; for f in ${names.join(' ')}; do cp "$S/$f.md" "$D/$f.md"; done`;
    writeFileSync(
      join(project, 'human-10.jsonl'),
      pair('human-10', 'Bash', { command: loop(dir, stems) }, SINCE + 1000, SINCE + 2000),
    );
    expect(claudeHumanWrites(h.store, query(found))).toEqual({
      value: found.map((p) => pathKey(p)).sort(),
    });
    // Каталог от каталога конфигурации (`skills/x/references`), без абсолютного пути.
    writeFileSync(
      join(project, 'human-10.jsonl'),
      pair(
        'human-10',
        'Bash',
        {
          command:
            'cd ~/.claude; for f in flutter-state; do cp d/$f.md skills/x/references/$f.md; done',
        },
        SINCE + 1000,
        SINCE + 2000,
      ),
    );
    expect(claudeHumanWrites(h.store, query(found))).toEqual({ value: [pathKey(found[1]!)] });

    const adr = join(dir, 'adr.md');
    const settings = h.settings;
    // Файл вне каталога конфигурации: его каталог ничего не доказывает.
    const outside = join(dirname(h.root), 'agentdeck-outside', 'x', 'flutter-state.md');
    const none = (command: string, extra: Partial<{ failed: boolean; at: number }> = {}) => {
      writeFileSync(
        join(project, 'human-10.jsonl'),
        pair(
          'human-10',
          'Bash',
          { command },
          extra.at ?? SINCE + 1000,
          (extra.at ?? SINCE + 1000) + 100,
          extra.failed,
        ),
      );
      return claudeHumanWrites(
        h.store,
        query([...found, adr, settings, outside], ['core-session']),
      );
    };
    // Имя без каталога; другой каталог с теми же именами; имя в составе длинного слова.
    expect(none('cat flutter-structure.md flutter-state')).toEqual({ value: [] });
    expect(none(loop(join(h.root, 'skills', 'y', 'references'), stems))).toEqual({ value: [] });
    expect(none(loop(dir, ['flutter-structure-extra', 'xflutter-state']))).toEqual({ value: [] });
    // Каталог, лишь начинающийся с каталога файла (`references2`), — другой каталог.
    expect(none(loop(`${dir}2`, stems))).toEqual({ value: [] });
    expect(none(loop(dirname(outside), ['flutter-state']))).toEqual({ value: [] });
    // Относительный путь с `..` к чужому каталогу не становится каталогом файла вне корня.
    expect(none('cp src/flutter-state.md ../agentdeck-outside/x/')).toEqual({ value: [] });
    // Каталог без имени.
    expect(none(`ls ${dir.replaceAll('\\', '/')}`)).toEqual({ value: [] });
    // Основа `adr` короче восьми знаков и без `-`/`_`: каталог и слово `adr` ничего не доказывают.
    expect(none(`ls ${dir.replaceAll('\\', '/')}; grep adr notes`)).toEqual({ value: [] });
    // Файл верхнего уровня: каталог — сам каталог конфигурации, основа `settings` ровно в 8 знаков.
    expect(none(`cd ${h.root.replaceAll('\\', '/')}; jq -r settings x`)).toEqual({ value: [] });
    // Отказ и запуск вне окна.
    expect(none(loop(dir, stems), { failed: true })).toEqual({ value: [] });
    expect(none(loop(dir, stems), { at: UNTIL + 1000 })).toEqual({ value: [] });
    expect(none(loop(dir, stems), { at: SINCE - 60_000 })).toEqual({ value: [] });
    // Разговор ядра с той же командой.
    writeFileSync(
      join(project, 'core-session.jsonl'),
      pair('core-session', 'Bash', { command: loop(dir, stems) }, SINCE + 1000, SINCE + 2000),
    );
    rmSync(join(project, 'human-10.jsonl'));
    expect(claudeHumanWrites(h.store, query(found, ['core-session']))).toEqual({ value: [] });
  });

  describe('the directory + name reading of a command (variables build the path)', () => {
    // Каталог конфигурации называется `.claude`, как у человека: закреплённая форма `.claude/agents`.
    function claudeHome() {
      const base = mkdtempSync(join(tmpdir(), 'agentdeck-human-writes-dir-'));
      temps.push(base);
      const root = join(base, '.claude');
      mkdirSync(join(root, 'projects'), { recursive: true });
      const project = join(root, 'projects', 'p');
      mkdirSync(project);
      return {
        store: join(root, 'projects'),
        project,
        agent: join(root, 'agents', 'code-reviewer.md'),
        rule: join(root, 'rules', 'review-style.md'),
        deep: join(root, 'skills', 'x', 'references', 'flutter-state.md'),
      };
    }
    const ran = (h: ReturnType<typeof claudeHome>, command: string, paths: string[]) => {
      writeFileSync(
        join(h.project, 'human-11.jsonl'),
        pair('human-11', 'Bash', { command }, SINCE + 1000, SINCE + 2000),
      );
      return claudeHumanWrites(h.store, query(paths));
    };

    it('a read-only command in another repository that names agents/ and the file name does not excuse the config file', () => {
      const h = claudeHome();
      const reads = [
        'pnpm vitest run src/agents/ -t code-reviewer',
        'grep -rn code-reviewer src/agents/',
        'ls src/rules/ | grep review-style',
      ];
      for (const command of reads)
        expect(ran(h, command, [h.agent, h.rule]), command).toEqual({ value: [] });
    });

    it('a one-segment directory needs the config directory name in front, and a write word', () => {
      const h = claudeHome();
      const key = pathKey(h.agent);
      // Закреплённая форма и слово записи — запись человека.
      expect(
        ran(h, 'for f in code-reviewer; do cp d/$f.md ~/.claude/agents/$f.md; done', [h.agent]),
      ).toEqual({ value: [key] });
      expect(ran(h, 'cd ~/.claude && mv /tmp/code-reviewer.md agents/', [h.agent])).toEqual({
        value: [],
      });
      // Закреплённая форма без слова записи — чтение.
      expect(ran(h, 'ls ~/.claude/agents/ | grep code-reviewer', [h.agent])).toEqual({ value: [] });
      // Слово записи без закреплённой формы — не тот каталог.
      expect(ran(h, 'cp d/code-reviewer.md src/agents/', [h.agent])).toEqual({ value: [] });
    });

    it('every write word and redirection counts; a stream redirect and /dev/null do not', () => {
      const h = claudeHome();
      const key = pathKey(h.agent);
      const writing = [
        `cp x ~/.claude/agents/code-reviewer.md`,
        `mv x ~/.claude/agents/code-reviewer.md`,
        `install -m 644 x ~/.claude/agents/code-reviewer.md`,
        `rsync -a x/ ~/.claude/agents/ # code-reviewer`,
        `ln -s x ~/.claude/agents/code-reviewer.md`,
        `echo hi | tee ~/.claude/agents/code-reviewer.md`,
        `echo hi > ~/.claude/agents/code-reviewer.md`,
        `echo hi >> ~/.claude/agents/code-reviewer.md`,
        `sed -i s/a/b/ ~/.claude/agents/code-reviewer.md`,
        `sed -n -i.bak s/a/b/ ~/.claude/agents/code-reviewer.md`,
        `Copy-Item x ~/.claude/agents/code-reviewer.md`,
        `Move-Item x ~/.claude/agents/code-reviewer.md`,
        `Set-Content ~/.claude/agents/code-reviewer.md hi`,
        `'hi' | Out-File ~/.claude/agents/code-reviewer.md`,
        `New-Item ~/.claude/agents/code-reviewer.md`,
      ];
      // Полный путь рядом со словом записи — и форма каталога с именем тоже сработала бы;
      // разбираются именно слова записи, поэтому путь собран через переменную.
      for (const command of writing) {
        const viaVariable = command
          .replace('~/.claude/agents/code-reviewer.md', '~/.claude/agents/$f.md')
          .replace('~/.claude/agents/', '~/.claude/agents/ code-reviewer ');
        expect(ran(h, viaVariable, [h.agent]), viaVariable).toEqual({ value: [key] });
      }
      const quiet = [
        'ls ~/.claude/agents/ code-reviewer 2>&1',
        'ls ~/.claude/agents/ code-reviewer > /dev/null',
        'ls ~/.claude/agents/ code-reviewer 2>/dev/null',
        'sed s/a/b/ ~/.claude/agents/ code-reviewer',
        'cat ~/.claude/agents/ code-reviewer.md | grep cpu',
      ];
      for (const command of quiet)
        expect(ran(h, command, [h.agent]), command).toEqual({ value: [] });
    });

    it('a script the command runs supplies the write word', () => {
      const h = claudeHome();
      writeFileSync(
        join(h.project, 'human-11.jsonl'),
        [
          pair(
            'human-11',
            'Write',
            {
              file_path: '/tmp/sync.sh',
              content: 'for f in code-reviewer; do cp d/$f.md ~/.claude/agents/$f.md; done\n',
            },
            SINCE + 500,
            SINCE + 600,
          ),
          pair('human-11', 'Bash', { command: 'bash /tmp/sync.sh' }, SINCE + 1000, SINCE + 2000),
        ].join(''),
      );
      expect(claudeHumanWrites(h.store, query([h.agent]))).toEqual({ value: [pathKey(h.agent)] });
      // Тот же скрипт без записи — чтение.
      writeFileSync(
        join(h.project, 'human-11.jsonl'),
        [
          pair(
            'human-11',
            'Write',
            {
              file_path: '/tmp/look.sh',
              content: 'for f in code-reviewer; do ls ~/.claude/agents/$f.md; done\n',
            },
            SINCE + 500,
            SINCE + 600,
          ),
          pair('human-11', 'Bash', { command: 'bash /tmp/look.sh' }, SINCE + 1000, SINCE + 2000),
        ].join(''),
      );
      expect(claudeHumanWrites(h.store, query([h.agent]))).toEqual({ value: [] });
    });

    it('a directory of two or more segments stays anchored without the config directory name', () => {
      const h = claudeHome();
      expect(
        ran(h, 'D=skills/x/references; for f in flutter-state; do cp d/$f.md $D/$f.md; done', [
          h.deep,
        ]),
      ).toEqual({ value: [pathKey(h.deep)] });
      expect(ran(h, 'ls skills/x/references; grep flutter-state notes', [h.deep])).toEqual({
        value: [],
      });
    });
  });
});
