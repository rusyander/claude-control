/**
 * @covers tools/help-shots/core-panel.mjs
 *
 * `tools/help-shots/core-panel.mjs`: список кадров сценария запуска (`SCENARIO_FRAMES.launch`) совпадает с
 * кадрами, которые тело сценария снимает. Список решает, открывает ли выбор `FRAMES=<кадр>` страницу запуска
 * по вариантам; новый кадр без записи в списке `FRAMES` не снял бы, лишняя запись открывала бы страницу зря (F-428).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('../help-shots/core-panel.mjs', import.meta.url), 'utf8');

/** Идентификаторы кадров, названные первым аргументом-строкой после `scenario, page,` в тексте. */
function shotIds(text) {
  return new Set(
    [...text.matchAll(/shotArea\(\s*scenario,\s*page,\s*'(\d\d-[a-z-]+)'/g)].map((m) => m[1]),
  );
}

describe('core-panel: кадры сценария запуска', () => {
  const start = source.indexOf("await eachVariant(page, 'launch'");
  const end = source.indexOf('await page.setViewportSize({ width: 1280, height: 900 });', start);
  const listed = new Set(
    [
      ...source
        .slice(source.indexOf('const SCENARIO_FRAMES'), source.indexOf('/** `VARIANTS='))
        .matchAll(/'(\d\d-[a-z-]+)'/g),
    ].map((m) => m[1]),
  );

  it('тело сценария найдено', () => {
    assert.ok(start > 0 && end > start, 'границы сценария запуска не найдены в core-panel.mjs');
  });

  it('каждый снятый в сценарии кадр есть в списке, и каждая запись списка — снимаемый кадр', () => {
    const shot = shotIds(source.slice(start, end));
    assert.deepEqual(
      [...shot].filter((id) => !listed.has(id)).sort(),
      [],
      'снимается, но не в списке',
    );
    assert.deepEqual(
      [...listed].filter((id) => !shot.has(id)).sort(),
      [],
      'в списке, но не снимается',
    );
  });
});
