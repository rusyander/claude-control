import { afterEach, describe, expect, it, vi } from 'vitest';
import { readTcpTable } from './tcp-table.ts';

/**
 * macOS: чтение таблицы TCP (`lsof`) делят все вопросы очереди, как на Windows (`win-helper`):
 * проверка вызывающего у каждой команды иначе запускала по `lsof` на вопрос, и на загруженной
 * машине запуски копились. Запуск процесса подменён — граница ОС; очередь — настоящая.
 */
const runs = vi.hoisted(() => [] as string[]);

vi.mock('./run-tool.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./run-tool.ts')>();
  return {
    ...actual,
    runTool: (exe: string) => {
      runs.push(exe);
      return new Promise((done) =>
        setTimeout(
          () =>
            done({
              ok: true,
              code: 0,
              stdout: `p${runs.length}\nn127.0.0.1:5179->127.0.0.1:50000\nTST=ESTABLISHED\n`,
              stderr: '',
              timedOut: false,
            }),
          30,
        ),
      );
    },
  };
});

afterEach(() => {
  runs.length = 0;
});

describe('F-38 readTcpTable darwin — одно чтение lsof на очередь вопросов', () => {
  it('двенадцать вопросов разом — два запуска: идущее и одно общее для очереди', async () => {
    const got = await Promise.all(Array.from({ length: 12 }, () => readTcpTable('darwin')));
    expect(runs).toEqual(['lsof', 'lsof']);
    expect(got.every((fact) => 'value' in fact)).toBe(true);
  });

  it('ответ очереди — чтение, начатое после вопроса, а не прежнее', async () => {
    const first = await readTcpTable('darwin');
    const second = await readTcpTable('darwin');
    expect(runs).toEqual(['lsof', 'lsof']);
    expect(second).not.toEqual(first);
  });

  it('вопросы по очереди — каждый свой запуск, ничего не залипает', async () => {
    await readTcpTable('darwin');
    await readTcpTable('darwin');
    await readTcpTable('darwin');
    expect(runs).toHaveLength(3);
  });
});
