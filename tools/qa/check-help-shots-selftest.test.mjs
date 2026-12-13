/**
 * @covers tools/qa/check-help-shots.mjs
 *
 * Самопроверка сторожа снимков справки (`--selftest`) идёт в тестовом прогоне, а не только в `pnpm shots`:
 * она обязана краснеть на подложенных поломках, включая `--fix-sizes` (подгонка на пиксель-два, отказ на
 * чужом кадре) и битый PNG (F-437, F-438).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./check-help-shots.mjs', import.meta.url));

describe('check-help-shots --selftest', () => {
  const run = spawnSync(process.execPath, [SCRIPT, '--selftest'], {
    encoding: 'utf8',
    timeout: 120_000,
  });

  it('проходит', () => {
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Самопроверка пройдена/);
  });

  it('проверяет подгонку размеров и битый PNG: каждая строка названа и без «ПЛОХО»', () => {
    for (const line of [
      '--fix-sizes: сдвиг на пиксель подогнан',
      '--fix-sizes: чужой кадр не подгоняется, а называется',
      '--fix-sizes: битый файл опись не меняет',
      'битый PNG краснит кадр независимо от описи',
    ]) {
      assert.ok(run.stdout.includes(`ок    ${line}`), `нет строки «${line}»`);
    }
    assert.doesNotMatch(run.stdout, /ПЛОХО/);
  });
});
