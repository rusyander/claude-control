import { MODEL_TOOL_DESCRIPTIONS, parseModelCall } from '@agentdeck/contracts/core/model-tools';
import { describe, expect, it } from 'vitest';

/**
 * Вызов `check`: ровно одно из checkId, argv, recordId; `from` только с recordId; имя записи — форма
 * ключа хранилища (из имени строится путь файла журнала), поэтому слеш и `..` не проходят.
 */

const ID = `${'ab'.repeat(32)}.0`;
const ok = (call: unknown) => parseModelCall('check', call).ok;

describe('check call: reading a record log by id', () => {
  it.each([
    ['a registry id', { checkId: 'tests' }],
    ['an argv', { argv: ['node', '-v'] }],
    ['a record id', { recordId: ID }],
    ['a record id with a start line', { recordId: ID, from: 80 }],
    ['a record id of the third attempt', { recordId: `${'0'.repeat(64)}.12` }],
  ])('%s → accepted', (_form, call) => {
    expect(ok(call)).toBe(true);
  });

  it.each([
    ['nothing named', {}],
    ['record id and check id', { recordId: ID, checkId: 'tests' }],
    ['record id and argv', { recordId: ID, argv: ['node'] }],
    ['a start line without a record id', { checkId: 'tests', from: 3 }],
    ['scope with a record id', { recordId: ID, scope: ['app'] }],
    ['a negative start line', { recordId: ID, from: -1 }],
    ['a fractional start line', { recordId: ID, from: 1.5 }],
    ['a path instead of an id', { recordId: '../../records/x.json' }],
    ['a path under the id', { recordId: `${'ab'.repeat(32)}.0/../../x` }],
    ['a backslash path', { recordId: `..\\${ID}` }],
    ['a short id', { recordId: 'rec-1' }],
    ['no attempt number', { recordId: 'ab'.repeat(32) }],
  ])('%s → refused', (_form, call) => {
    expect(ok(call)).toBe(false);
  });

  it('the description the model reads names the record-id read and no file path', () => {
    const text = MODEL_TOOL_DESCRIPTIONS.check;
    expect(text).toContain('"recordId"');
    expect(text).toMatch(/no file path/);
    expect(text).not.toMatch(/the log path/);
  });

  // rr-l-01 (06.12): описание молчало о `scope`, и модель передала туда каталог — ядро прогнало его
  // как имя теста, ноль тестов, «красно». Модель узнаёт, что берёт поле, только из этого текста.
  it('the description the model reads says scope takes units or test names, and a path is refused', () => {
    const text = MODEL_TOOL_DESCRIPTIONS.check;
    expect(text).toMatch(/`scope`/);
    expect(text).toMatch(/unit names/);
    expect(text).toMatch(/test names/);
    expect(text).toMatch(/path is refused/);
  });

  // rr-l-01 (06.12, review 🔴2): реестр называет единицы именами пакетов, и «каталог пакета вроде
  // apps/core» вёл модель к пути, который ядро отклоняет, — первый вызов терялся.
  it('the description names units as the check refusal lists them (package names, `.` for the root) and offers no directory example', () => {
    const text = MODEL_TOOL_DESCRIPTIONS.check;
    expect(text).toMatch(/as listed in the check refusal/);
    expect(text).toMatch(/package names such as @scope\/pkg/);
    expect(text).toMatch(/`\.` for the root/);
    expect(text).not.toMatch(/apps\/core/);
    expect(text).not.toMatch(/package dir/);
  });
});
