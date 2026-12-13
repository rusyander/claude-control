import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * language-guard комплекта: машинная нагрузка в `.agent/tmp` (блок ```agentdeck:*``` — ответы
 * сит, данные доставки) не считается прозой. Её строки — доказательства, их читает инструмент,
 * лента панели их вырезает (аудит g0, F-07: группа обошла отказ маркером для людских файлов).
 * Запуск — через диспетчер событий, как его зовёт hooks.json.
 */

const DISPATCH = join(builtinKitDir(), 'hooks', 'lib', 'run.mjs');
const dir = mkdtempSync(join(tmpdir(), 'kit-lang-guard-'));
const AG = join(dir, '.agent');
const TMP = join(AG, 'tmp');
mkdirSync(TMP, { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ru =
  '# Заметки агента\n\nЭтот документ описывает архитектуру проекта и содержит важные сведения о том, ' +
  'как устроены хуки, скиллы и правила работы агента в этом репозитории. Здесь накапливаются решения.';
const en =
  '# Notes\n\nThis document describes the architecture and the hooks used in this repository, with ' +
  'decisions and gotchas collected over time by the agent.';
const sieveJson =
  '{"sieve":"tests","verdict":"fail","evidence":"Кейс номер семь красный на основной ветке, ' +
  'причина в окружении стенда: база не поднялась, повтор не помог, задача ждёт решения человека."}';
const fenced = (body: string, tag = 'agentdeck:sieves') => '```' + tag + '\n' + body + '\n```\n';
const payload = 'Sieve answers for this delivery.\n\n' + fenced(sieveJson);
const STALE = 'reloads every session';

const onDisk = join(TMP, 'answer-disk.md');
writeFileSync(onDisk, payload, 'utf8');
const proseNote = join(TMP, 'note-disk.md');
writeFileSync(proseNote, en, 'utf8');

/** The language-guard verdict only: another kit guard's word is not this module's. */
function guard(
  tool_name: string,
  tool_input: object,
  env: Record<string, string> = {},
): { decision: string; reason: string } {
  const out = spawnSync(process.execPath, [DISPATCH, 'pre'], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name,
      tool_input,
      session_id: 'kit-lang-guard',
      cwd: dir,
    }),
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENTDECK_KIT_VARIANT: '',
      AGENTDECK_STEP_KIND: '',
      AGENTDECK_KIT_STATE: join(dir, 'state'),
      ...env,
    },
    timeout: 15_000,
  }).stdout.trim();
  const hook = out
    ? (
        JSON.parse(out) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        }
      ).hookSpecificOutput
    : undefined;
  const reason = hook?.permissionDecisionReason ?? '';
  const own = /language-guard|non-English language/.test(reason);
  return {
    decision: own ? (hook?.permissionDecision ?? 'allow') : 'allow',
    reason: own ? reason : '',
  };
}

const write = (file: string, content: string) => guard('Write', { file_path: file, content });

/**
 * A foreign CLI's call through the real dispatcher (`--cli=<name>`), its own tool name and fields.
 * Gemini answers `{decision:'block', reason}`; OpenCode and Kimi answer in Claude's hookSpecificOutput.
 * Only language-guard's own verdict counts.
 */
function foreign(
  cli: string,
  event: string,
  tool_name: string,
  tool_input: object,
): { decision: string; reason: string } {
  const out = spawnSync(process.execPath, [DISPATCH, 'pre', `--cli=${cli}`], {
    input: JSON.stringify({
      hook_event_name: event,
      tool_name,
      tool_input,
      session_id: `kit-lang-guard-${cli}`,
      cwd: dir,
    }),
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENTDECK_KIT_CLI: '',
      AGENTDECK_KIT_VARIANT: '',
      AGENTDECK_STEP_KIND: '',
      AGENTDECK_KIT_STATE: join(dir, 'state'),
    },
    timeout: 15_000,
  }).stdout.trim();
  const json = out
    ? (JSON.parse(out) as {
        decision?: string;
        reason?: string;
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      })
    : {};
  const decision = json.decision ?? json.hookSpecificOutput?.permissionDecision ?? 'allow';
  const reason = json.reason ?? json.hookSpecificOutput?.permissionDecisionReason ?? '';
  const own = /language-guard|non-English language/.test(reason);
  return { decision: own ? decision : 'allow', reason: own ? reason : '' };
}

describe('language-guard: машинная нагрузка в .agent/tmp', () => {
  it('буквы внутри блока agentdeck:* в tmp не считаются', () => {
    expect(write(join(TMP, 'answer-sieves.md'), payload).decision).toBe('allow');
  });

  it('незакрытый блок agentdeck:* в tmp — всё ещё данные', () => {
    const open = 'Sieve answers.\n\n```agentdeck:sieves\n' + sieveJson + '\n';
    expect(write(join(TMP, 'answer-open.md'), open).decision).toBe('allow');
  });

  it('блок agentdeck:* вне tmp судится как проза', () => {
    expect(write(join(AG, 'answer-sieves.md'), payload).decision).toBe('deny');
  });

  it('обычный блок кода в tmp судится как проза', () => {
    expect(write(join(TMP, 'plain.md'), 'Notes.\n\n' + fenced(sieveJson, 'json')).decision).toBe(
      'deny',
    );
  });

  it('русская проза рядом с блоком в tmp судится, без «reloads every session»', () => {
    const v = write(join(TMP, 'mixed.md'), ru + '\n\n' + fenced('{"verdict":"pass"}'));
    expect(v.decision).toBe('deny');
    expect(v.reason).not.toContain(STALE);
    expect(v.reason).toContain('agentdeck:');
  });

  it('правка внутри блока agentdeck:* файла в tmp проходит', () => {
    const v = guard('Edit', {
      file_path: onDisk,
      old_string: '"verdict":"fail"',
      new_string:
        '"verdict":"fail","note":"Кейс красный на основной ветке, причина в окружении стенда: ' +
        'база не поднялась, повтор не помог, задача ждёт решения человека."',
    });
    expect(v.decision).toBe('allow');
  });

  it('правка прозы заметки в tmp судится', () => {
    const v = guard('Edit', { file_path: proseNote, old_string: 'This document', new_string: ru });
    expect(v.decision).toBe('deny');
    expect(v.reason).not.toContain(STALE);
  });

  it('отказ вне tmp сохраняет причину о перезагрузке', () => {
    const v = write(join(AG, 'reload-reason.md'), ru);
    expect(v.decision).toBe('deny');
    expect(v.reason).toContain(STALE);
  });
});

/**
 * Малая правка уже существующего файла (Edit, ≤15 строк и ≤3000 символов с каждой стороны, без
 * replace_all) не спрашивает: ни language-guard о файле не на английском, ни agent-doc-location о
 * файле вне канонической раскладки. Запись целиком, новый файл и большая правка спрашивают как прежде.
 */
const ruDoc = join(AG, 'ru-doc.md');
writeFileSync(ruDoc, ru, 'utf8');
// The guard judges a fragment only past 100 letters: every new_string here carries that much Russian.
const lines16 = Array.from({ length: 16 }, (_, i) => `Строка номер ${i + 1} русского текста`).join(
  '\n',
);
const edit = (extra: object) =>
  guard('Edit', { file_path: ruDoc, old_string: 'важные сведения', ...extra });

describe('language-guard: малая правка файла не на английском', () => {
  it('малая русская правка проходит без вопроса', () => {
    expect(ru.split('\n').length).toBeLessThanOrEqual(15);
    expect(edit({ new_string: ru }).decision).toBe('allow');
  });

  it('16 строк — вопрос', () => {
    expect(edit({ new_string: lines16 }).decision).toBe('ask');
  });

  it('replace_all — вопрос', () => {
    expect(edit({ new_string: ru, replace_all: true }).decision).toBe('ask');
  });

  it('больше 3000 символов — вопрос', () => {
    // One line, so only the character limit can decide.
    const big = ru.repeat(Math.ceil(3001 / ru.length)).replace(/\n/g, ' ');
    expect(big.length).toBeGreaterThan(3000);
    expect(edit({ new_string: big }).decision).toBe('ask');
  });

  it('Kimi Code: Edit с path и replace_all — вопрос, без него — без вопроса', () => {
    const kimi = (extra: object) =>
      guard(
        'Edit',
        { path: ruDoc, old_string: 'важные сведения', new_string: ru, ...extra },
        { AGENTDECK_KIT_CLI: 'kimi' },
      );
    expect(kimi({}).decision).toBe('allow');
    // Kimi has no ask dialog: the kit turns the ask into a deny naming the user's yes.
    const asked = kimi({ replace_all: true });
    expect(asked.decision).toBe('deny');
    expect(asked.reason).toContain("Needs the user's yes first");
    expect(asked.reason).toContain('non-English language');
  });

  it('OpenCode: replaceAll — вопрос, без него — без вопроса', () => {
    const oc = (extra: object) =>
      foreign('opencode', 'PreToolUse', 'edit', {
        filePath: ruDoc,
        oldString: 'важные сведения',
        newString: ru,
        ...extra,
      });
    expect(oc({}).decision).toBe('allow');
    const asked = oc({ replaceAll: true });
    expect(asked.decision).toBe('deny');
    expect(asked.reason).toContain('non-English language');
  });

  it('Gemini: expected_replacements больше 1 — вопрос, 1 — без вопроса', () => {
    const gm = (n: number) =>
      foreign('gemini', 'BeforeTool', 'replace', {
        file_path: ruDoc,
        old_string: 'важные сведения',
        new_string: ru,
        expected_replacements: n,
      });
    expect(gm(1).decision).toBe('allow');
    const asked = gm(6);
    expect(asked.decision).toBe('block');
    expect(asked.reason).toContain('non-English language');
  });

  it('старая сторона в 16 строк при малой новой — вопрос', () => {
    const old16 = Array.from({ length: 16 }, (_, i) => `old line ${i + 1}`).join('\n');
    expect(guard('Edit', { file_path: ruDoc, old_string: old16, new_string: ru }).decision).toBe(
      'ask',
    );
  });

  it('старая сторона больше 3000 символов в одну строку при малой новой — вопрос', () => {
    const bigOld = 'x'.repeat(3001);
    expect(guard('Edit', { file_path: ruDoc, old_string: bigOld, new_string: ru }).decision).toBe(
      'ask',
    );
  });

  it('Qwen: replace с expected_replacements больше 1 — вопрос, 1 — без вопроса', () => {
    const qw = (n: number) =>
      guard(
        'replace',
        {
          file_path: ruDoc,
          old_string: 'важные сведения',
          new_string: ru,
          expected_replacements: n,
        },
        { AGENTDECK_KIT_CLI: 'qwen' },
      );
    expect(qw(1).decision).toBe('allow');
    const asked = qw(6);
    expect(asked.decision).toBe('ask');
    expect(asked.reason).toContain('non-English language');
  });

  it('Kimi и OpenCode: флаг замены строкой "true" — вопрос, как у Claude', () => {
    const kimi = guard(
      'Edit',
      { path: ruDoc, old_string: 'важные сведения', new_string: ru, replace_all: 'true' },
      { AGENTDECK_KIT_CLI: 'kimi' },
    );
    expect(kimi.decision).toBe('deny');
    const oc = foreign('opencode', 'PreToolUse', 'edit', {
      filePath: ruDoc,
      oldString: 'важные сведения',
      newString: ru,
      replaceAll: 'true',
    });
    expect(oc.decision).toBe('deny');
    expect(edit({ new_string: ru, replace_all: 'true' }).decision).toBe('ask');
  });

  it('пустая old_string (вставка в существующий файл) — вопрос', () => {
    expect(edit({ old_string: '', new_string: ru }).decision).toBe('ask');
  });

  it('запись целиком — вопрос', () => {
    expect(write(ruDoc, ru + '\n\nЕщё один абзац.').decision).toBe('ask');
  });
});

/**
 * Правка из нескольких частей (Claude MultiEdit, OpenCode multiedit) судится как сумма своих частей:
 * новый текст всех частей проходит охрану языка, освобождение малой правки — только если суммарные
 * старая и новая стороны укладываются в те же 15 строк / 3000 символов и ни одна часть не replace_all.
 */
const enDoc = join(AG, 'en-doc.md');
writeFileSync(enDoc, en, 'utf8');
const lines8 = (tag: string) =>
  Array.from({ length: 8 }, (_, i) => `${tag} строка ${i + 1} русского текста про хуки`).join('\n');

describe('language-guard: правка из нескольких частей', () => {
  const multi = (file: string, edits: object[]) => guard('MultiEdit', { file_path: file, edits });

  it('MultiEdit с русскими частями в английский документ — отказ', () => {
    const v = multi(enDoc, [
      { old_string: 'This document', new_string: lines8('Первая') },
      { old_string: 'the agent', new_string: lines8('Вторая') },
    ]);
    expect(v.decision).toBe('deny');
    expect(v.reason).toContain('language-guard');
  });

  it('MultiEdit в русский документ: малая сумма — без вопроса; сумма 16 строк — вопрос', () => {
    expect(
      multi(ruDoc, [{ old_string: 'важные сведения', new_string: lines8('Одна') }]).decision,
    ).toBe('allow');
    const asked = multi(ruDoc, [
      { old_string: 'важные сведения', new_string: lines8('Первая') },
      { old_string: 'Здесь накапливаются', new_string: lines8('Вторая') },
    ]);
    expect(asked.decision).toBe('ask');
  });

  it('MultiEdit: старые стороны двух частей по 9 строк (в сумме 18) при малой новой — вопрос', () => {
    const old9 = (tag: string) =>
      Array.from({ length: 9 }, (_, i) => `${tag} old line ${i + 1}`).join('\n');
    const v = multi(ruDoc, [
      { old_string: old9('first'), new_string: ru },
      { old_string: old9('second'), new_string: 'x' },
    ]);
    expect(v.decision).toBe('ask');
  });

  it('MultiEdit в tmp: одна часть в машинном блоке, другая — русская проза вне него — отказ', () => {
    const v = multi(onDisk, [
      {
        old_string: '"verdict":"fail"',
        new_string: '"verdict":"fail","note":"Кейс красный на основной ветке."',
      },
      { old_string: 'Sieve answers for this delivery.', new_string: ru },
    ]);
    expect(v.decision).toBe('deny');
    expect(v.reason).toContain('language-guard');
  });

  it('MultiEdit: одна часть с replace_all — вопрос', () => {
    const v = multi(ruDoc, [
      { old_string: 'важные сведения', new_string: ru },
      { old_string: 'агента', new_string: 'агентов', replace_all: true },
    ]);
    expect(v.decision).toBe('ask');
  });

  it('OpenCode multiedit: русские части в английский документ — отказ; малая в русский — без вопроса, replaceAll — отказ', () => {
    const oc = (file: string, edits: object[]) =>
      foreign('opencode', 'PreToolUse', 'multiedit', { filePath: file, edits });
    expect(oc(enDoc, [{ oldString: 'This document', newString: ru }]).decision).toBe('deny');
    expect(oc(ruDoc, [{ oldString: 'важные сведения', newString: ru }]).decision).toBe('allow');
    const asked = oc(ruDoc, [{ oldString: 'важные сведения', newString: ru, replaceAll: true }]);
    expect(asked.decision).toBe('deny');
    expect(asked.reason).toContain('non-English language');
  });
});

/** The agent-doc-location verdict only, in a real repository root (a `.git` dir). */
const repo = join(dir, 'repo');
mkdirSync(join(repo, '.git'), { recursive: true });
mkdirSync(join(repo, 'pkg'), { recursive: true });
const pkgDoc = join(repo, 'pkg', 'CLAUDE.md');
writeFileSync(pkgDoc, en, 'utf8');
function located(tool_input: object, tool_name = 'Edit'): string {
  const out = spawnSync(process.execPath, [DISPATCH, 'pre'], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name,
      tool_input: { file_path: pkgDoc, ...tool_input },
      session_id: 'kit-doc-location',
      cwd: repo,
    }),
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENTDECK_KIT_VARIANT: '',
      AGENTDECK_STEP_KIND: '',
      AGENTDECK_KIT_STATE: join(dir, 'state'),
    },
    timeout: 15_000,
  }).stdout.trim();
  const hook = out
    ? (
        JSON.parse(out) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        }
      ).hookSpecificOutput
    : undefined;
  const own = /outside the canonical layout/.test(hook?.permissionDecisionReason ?? '');
  return own ? (hook?.permissionDecision ?? 'allow') : 'allow';
}

describe('agent-doc-location: малая правка файла вне раскладки', () => {
  it('малая правка существующего файла проходит без вопроса', () => {
    expect(located({ old_string: 'This document', new_string: 'The document' })).toBe('allow');
  });

  it('16 строк — вопрос о раскладке', () => {
    // English lines: a Russian fragment would meet language-guard's deny first.
    const en16 = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join('\n');
    expect(located({ old_string: 'This document', new_string: en16 })).toBe('ask');
  });

  it('MultiEdit: малая сумма частей — без вопроса; сумма 16 строк — вопрос о раскладке', () => {
    const en8 = (tag: string) =>
      Array.from({ length: 8 }, (_, i) => `${tag} line ${i + 1}`).join('\n');
    expect(
      located(
        { edits: [{ old_string: 'This document', new_string: 'The document' }] },
        'MultiEdit',
      ),
    ).toBe('allow');
    expect(
      located(
        {
          edits: [
            { old_string: 'This document', new_string: en8('first') },
            { old_string: 'the agent', new_string: en8('second') },
          ],
        },
        'MultiEdit',
      ),
    ).toBe('ask');
  });
});
