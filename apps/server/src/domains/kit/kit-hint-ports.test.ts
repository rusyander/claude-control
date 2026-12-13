// Ports from the global layer into the kit (stage 15–17): what counts as a test file for push sieves,
// the docs-order hint that fires only when the doc noun and the tidy verb share one sentence, the
// live-watch route of the skill hint, and frozen doc roots (hands-off dirs the validator scans for
// secrets only).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

const kitModule = async <T>(...rel: string[]): Promise<T> =>
  (await import(pathToFileURL(join(builtinKitDir(), ...rel)).href)) as T;

describe('push-sieves-scan: тест узнаётся по имени файла, папка tests внутри исходников — код', () => {
  it('тестовые имена разных языков считаются тестами', async () => {
    const { isTestPath } = await kitModule<{ isTestPath: (p: string) => boolean }>(
      'hooks',
      'lib',
      'push-sieves-scan.mjs',
    );
    for (const p of [
      'svc/api/handler_test.go',
      'svc/tests_helpers/test_parse.py',
      'core/src/main/java/FooTest.java',
      'web/src/a.test.tsx',
      'web/src/__tests__/b.ts',
      'e2e/login.ts',
      'tests/conftest.py',
      'test.mjs',
    ])
      expect(isTestPath(p), p).toBe(true);
  });

  it('папка tests или qa внутри исходников — код продукта, не тест', async () => {
    const { isTestPath, isProductCode } = await kitModule<{
      isTestPath: (p: string) => boolean;
      isProductCode: (p: string) => boolean;
    }>('hooks', 'lib', 'push-sieves-scan.mjs');
    for (const p of [
      'apps/web/src/entities/tests/model.ts',
      'tools/qa/check-a11y.mjs',
      'src/e2e/runner.ts',
    ]) {
      expect(isTestPath(p), p).toBe(false);
      expect(isProductCode(p), p).toBe(true);
    }
  });
});

describe('docs-order-hint: существительное и глагол наведения порядка — в одном предложении', () => {
  const saved = process.env.AGENTDECK_KIT_DOC_TRIAGE_HINT;
  afterEach(() => {
    if (saved === undefined) delete process.env.AGENTDECK_KIT_DOC_TRIAGE_HINT;
    else process.env.AGENTDECK_KIT_DOC_TRIAGE_HINT = saved;
  });
  const load = () =>
    kitModule<{ default: (input: unknown, prompt: string) => string | null }>(
      'hooks',
      'lib',
      'prompt',
      'docs-order-hint.mjs',
    );

  it('одна фраза «приведи документацию в порядок» направляет в docs-triage', async () => {
    const { default: hint } = await load();
    expect(hint({}, 'Приведи документацию в порядок, пожалуйста')).toMatch(/docs-triage/);
    expect(hint({}, 'Please tidy the docs folder')).toMatch(/docs-triage/);
  });

  it('слова в разных предложениях длинного задания не срабатывают', async () => {
    const { default: hint } = await load();
    const brief =
      'Fix the docs-site module build.\n' +
      'x'.repeat(200) +
      '\nNote from the meeting: consolidation of the payment flows is planned.';
    expect(hint({}, brief)).toBeNull();
    expect(hint({}, 'Напиши документацию к модулю. Потом почисти логи.')).toBeNull();
  });

  it('выключатель гасит подсказку', async () => {
    process.env.AGENTDECK_KIT_DOC_TRIAGE_HINT = '0';
    const { default: hint } = await load();
    expect(hint({}, 'Tidy the docs')).toBeNull();
  });
});

describe('skill-hint: живое наблюдение ведёт в watchdog, функции панели «сторож групп» и «наблюдатель» молчат', () => {
  const keys = ['AGENTDECK_STEP_KIND', 'AGENTDECK_KIT_SKILL_HINT', 'CLAUDE_SKILL_HINT'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const watched = async (prompt: string) => {
    for (const k of keys) delete process.env[k];
    const { default: hint } = await kitModule<{
      default: (input: unknown, prompt: string) => string | null;
    }>('hooks', 'lib', 'prompt', 'skill-hint.mjs');
    return (hint({}, prompt) ?? '').includes('agentdeck-kit:watchdog');
  };

  it('повелительные формы наблюдения называют watchdog', async () => {
    for (const p of [
      'запусти агента и следи.',
      'фиксь всё, что найдёшь',
      'будь сторожем над этой сессией',
      'следи за группой',
      'смотри что происходит в группе #2',
      'продолжай следить',
    ])
      expect(await watched(p), p).toBe(true);
  });

  it('забота, описание функции панели и разбор замечаний — не наблюдение', async () => {
    for (const p of [
      'следи, чтобы не было дублей в списке',
      'панель следит за группой и шлёт сигналы',
      'сторож групп не срабатывает на R12',
      'включи сторож групп в настройках',
      'смотри, что происходит: кнопка не нажимается',
      'вот замечания ревьюера, фикси всё',
      'проверь все файлы, ничего не пропускай',
      'обнови протокол live watch',
    ])
      expect(await watched(p), p).toBe(false);
  });

  it('шаг задачи ядра не получает подсказку', async () => {
    const { default: hint } = await kitModule<{
      default: (input: unknown, prompt: string) => string | null;
    }>('hooks', 'lib', 'prompt', 'skill-hint.mjs');
    for (const k of keys) delete process.env[k];
    process.env.AGENTDECK_STEP_KIND = 'implement';
    expect(hint({}, 'следи за группой')).toBeNull();
  });
});

describe('doc-policy freeze: замороженная папка — только поиск секретов, keep и freeze не стирают друг друга', () => {
  const base = mkdtempSync(join(tmpdir(), 'kit-freeze-'));
  const repo = join(base, 'repo');
  const store = join(base, 'doc-hygiene.json');
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, '.agent', 'private'), { recursive: true });
  // Cyrillic agent doc with a non-canonical name: the validator flags it unless the dir is frozen.
  writeFileSync(
    join(repo, '.agent', 'private', 'notes.md'),
    '# Заметки\n\nЛичные заметки по проекту.\n',
  );
  writeFileSync(
    join(repo, '.agent', 'private', 'keys.md'),
    `# Keys\n\nkey ${'AKIA' + 'Q'.repeat(16)}\n`,
  );
  const env = { ...process.env, AGENTDECK_KIT_DOC_POLICY_STORE: store };
  const tool = (name: string, args: string[]) => {
    try {
      return execFileSync(process.execPath, [join(builtinKitDir(), 'tools', name), ...args], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return String((e as { stdout?: string }).stdout ?? '');
    }
  };

  it('без заморозки валидатор говорит о файле, после freeze — только о секрете', () => {
    expect(tool('docs-validate.mjs', [repo])).toMatch(/\.agent\/private\/notes\.md/);
    tool('doc-policy-set.mjs', [repo, 'freeze', '.agent/private']);
    const out = tool('docs-validate.mjs', [repo]);
    expect(out).not.toMatch(/\.agent\/private\/notes\.md/);
    expect(out).toMatch(/SECRET\s+\.agent\/private\/keys\.md/);
  });

  it('keep после freeze сохраняет замороженные папки, strict чистит обе', () => {
    tool('doc-policy-set.mjs', [repo, 'keep', 'docs/ai']);
    const rec = Object.values(
      JSON.parse(readFileSync(store, 'utf8')).projects as Record<
        string,
        { extraRoots: string[]; frozenRoots?: string[] }
      >,
    )[0];
    expect(rec?.extraRoots).toEqual(['docs/ai']);
    expect(rec?.frozenRoots).toEqual(['.agent/private']);
    tool('doc-policy-set.mjs', [repo, 'strict']);
    expect(JSON.parse(readFileSync(store, 'utf8')).projects).toEqual({});
  });

  it('валидатор: игнорируемое git не проверяется, архив вложенной папки освобождён, ссылка в коде — не ссылка', () => {
    const real = join(base, 'real');
    // `generated/`, not `vendor/`: the walk already skips vendor dirs by name, git-ignore must do the rest.
    mkdirSync(join(real, 'generated'), { recursive: true });
    mkdirSync(join(real, '.agent', 'private', 'archive'), { recursive: true });
    execFileSync('git', ['init', '-q', real]);
    writeFileSync(join(real, '.gitignore'), 'generated/\n');
    writeFileSync(join(real, 'README.md'), '# Readme\n\n[ok](README.md)\n');
    writeFileSync(
      join(real, 'generated', 'notes.md'),
      '# Generated\n\n[gone](missing-vendor.md)\n',
    );
    writeFileSync(
      join(real, '.agent', 'private', 'archive', 'old.md'),
      '# Архив\n\nСтарые заметки по проекту.\n',
    );
    writeFileSync(
      join(real, 'docs.md'),
      '# Docs\n\n```js\nconst re = /[\'"](lucide-react)/;\n```\n\n`[x](in-code.md)` and [real](missing-real.md)\n',
    );
    const out = tool('docs-validate.mjs', [real]);
    expect(out).not.toMatch(/missing-vendor\.md/);
    expect(out).toMatch(/skipped as gitignored: 1/);
    expect(out).not.toMatch(/\.agent\/private\/archive\/old\.md/);
    expect(out).not.toMatch(/lucide-react|in-code\.md/);
    expect(out).toMatch(/LINK\s+docs\.md → missing-real\.md/);
    expect(tool('docs-validate.mjs', [real, '--include-ignored'])).toMatch(/missing-vendor\.md/);
  });

  it('freeze без папок отказывает и ничего не пишет', () => {
    expect(() =>
      execFileSync(
        process.execPath,
        [join(builtinKitDir(), 'tools', 'doc-policy-set.mjs'), repo, 'freeze'],
        { env, stdio: 'pipe' },
      ),
    ).toThrow();
  });
});
