/**
 * Снятие рабочего каталога ноги не роняет её вердикт: каталог, который держит переживший стенд
 * процесс (EBUSY), называется в протоколе, его держатель снимается по номеру, а неснятый каталог —
 * строка протокола, не исключение из `finally`. Сухой режим: разговоры Claude из дома не трогаются.
 * Запуск: `node --test tools/qa/proof/live/drop-work-dir.test.mjs`.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dropWorkDir } from './common.mjs';

const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

/** Каталог теста; снимается после теста и при его провале (прогон мутантов иначе оставлял их в temp). */
function workDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p10live-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'repo-worktrees', 'copy'), { recursive: true });
  writeFileSync(join(dir, 'repo-worktrees', 'copy', 'a.txt'), 'x');
  return dir;
}

test('свободный каталог снимается с первой попытки, держателей не ищут', (t) => {
  const dir = workDir(t);
  const lines = [];
  let reaped = 0;
  const ok = dropWorkDir(dir, {
    dry: true,
    log: (l) => lines.push(l),
    impl: {
      reap: () => {
        reaped += 1;
        return {};
      },
    },
  });
  assert.equal(ok, true);
  assert.equal(existsSync(dir), false);
  assert.equal(reaped, 0);
  assert.deepEqual(lines, []);
});

test('занятый каталог: держатель назван и снят, вторая попытка снимает каталог', (t) => {
  const dir = workDir(t);
  const lines = [];
  let held = true;
  const calls = [];
  const ok = dropWorkDir(dir, {
    dry: true,
    log: (l) => lines.push(l),
    impl: {
      remove: (path, opts) => {
        calls.push(opts);
        if (held) throw busy();
        rmSync(path, opts);
      },
      reap: (root) => {
        assert.equal(root, dir);
        held = false;
        return { found: [{ pid: 4242, why: 'строка запуска' }], killed: [4242] };
      },
    },
  });
  assert.equal(ok, true);
  assert.equal(existsSync(dir), false);
  assert.deepEqual(lines, ['рабочий каталог держит PID 4242 (строка запуска)']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].retryDelay, 500);
});

test('каталог так и не снят: строка в протоколе, исключения нет', (t) => {
  const dir = workDir(t);
  const lines = [];
  let ok;
  assert.doesNotThrow(() => {
    ok = dropWorkDir(dir, {
      dry: true,
      log: (l) => lines.push(l),
      impl: {
        remove: () => {
          throw busy();
        },
        reap: () => ({ found: [], unknown: 'снимка процессов нет' }),
      },
    });
  });
  assert.equal(ok, false);
  assert.deepEqual(lines, [
    'держатели каталога не найдены: снимка процессов нет',
    `рабочий каталог не снят: ${dir} — EBUSY`,
  ]);
});

test('F-96: сбой переноса разговоров не роняет снятие каталога и называется в протоколе', (t) => {
  const dir = workDir(t);
  const out = mkdtempSync(join(tmpdir(), 'p10live-out-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  // Дом человека — временный; в нём каталог разговоров этого рабочего каталога.
  const projects = join(out, 'home-projects');
  const mine = join(projects, dir.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, 's.jsonl'), 'x');
  // Каталог протокола — файл: копирование в него падает.
  const outFile = join(out, 'protocol-is-a-file');
  writeFileSync(outFile, 'file');
  const lines = [];
  let ok;
  assert.doesNotThrow(() => {
    ok = dropWorkDir(dir, {
      dry: false,
      outDir: outFile,
      projectsDir: projects,
      log: (l) => lines.push(l),
    });
  });
  assert.equal(ok, true, 'каталог снят, вердикт цел');
  assert.equal(existsSync(dir), false);
  assert.match(lines.join('\n'), /не унесены/);
  assert.equal(existsSync(join(mine, 's.jsonl')), true, 'разговор не потерян');
});

test('F-91: поиск держателей упал — каталог не снят, но исключения нет, строка названа', (t) => {
  const dir = workDir(t);
  const lines = [];
  let ok;
  assert.doesNotThrow(() => {
    ok = dropWorkDir(dir, {
      dry: true,
      log: (l) => lines.push(l),
      impl: {
        remove: () => {
          throw busy();
        },
        reap: () => {
          throw new Error('нет снимка процессов');
        },
      },
    });
  });
  assert.equal(ok, false);
  assert.match(lines.join('\n'), /нет снимка процессов/);
  assert.match(lines.join('\n'), /рабочий каталог не снят/);
});
