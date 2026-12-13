import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  appendFileSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanAnalytics } from './scanner.ts';
import { MEMO_VERSION } from './scanner/memo.ts';
import { runScanInWorker } from './scanner/off-thread.ts';
import type { ScanOptions } from './scanner.ts';

/**
 * Сколько транскриптов реально открыто на чтение. Читает файл только разбор
 * (память читается другим вызовом), поэтому число открытий — это число файлов,
 * которые обход разбирал, а не взял из памяти.
 */
const opened = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createReadStream: ((path: string, ...rest: unknown[]) => {
      opened.paths.push(String(path));
      return (actual.createReadStream as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.createReadStream,
  };
});

/**
 * Память разбора транскриптов: на каждый файл — что из него вынул обход, по ключу
 * «путь + размер + время изменения». Настоящий сканер и настоящие файлы во
 * временном каталоге; память лежит в своём временном каталоге, не в доме панели.
 */
describe('память разбора транскриптов', () => {
  let root: string;
  let projectsDir: string;
  let memoDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cc-scan-memo-'));
    projectsDir = join(root, 'projects');
    memoDir = join(root, 'memo');
    mkdirSync(projectsDir, { recursive: true });
    opened.paths.length = 0;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // Момент фиксирован: период задаётся явно и не зависит от того, когда идёт прогон.
  const BASE = Date.UTC(2026, 5, 15, 12, 0, 0);
  const at = (seconds: number): string => new Date(BASE + seconds * 1000).toISOString();
  const options = (extra: Partial<ScanOptions> = {}): ScanOptions => ({
    days: 30,
    since: BASE - 3600_000,
    until: BASE + 3600_000,
    recentSessionsLimit: 25,
    memoDir,
    ...extra,
  });

  function write(rel: string, entries: unknown[]): string {
    const path = join(projectsDir, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return path;
  }

  /** Строка ответа: по строке на блок, usage повторён, `output_tokens` растёт. */
  function line(opts: {
    session: string;
    second: number;
    id: string;
    output?: number;
    input?: number;
    cwd?: string;
    tools?: string[];
    model?: string;
    legacy?: boolean;
  }): Record<string, unknown> {
    return {
      type: 'assistant',
      timestamp: at(opts.second),
      sessionId: opts.session,
      cwd: opts.cwd ?? '/work/a',
      gitBranch: 'main',
      ...(opts.legacy ? {} : { requestId: `req_${opts.id}` }),
      message: {
        ...(opts.legacy ? {} : { id: `msg_${opts.id}` }),
        model: opts.model ?? 'claude-opus-4-8',
        content: (opts.tools ?? []).map((name) => ({ type: 'tool_use', name, input: {} })),
        usage: {
          input_tokens: opts.input ?? 1000,
          output_tokens: opts.output ?? 10,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 50,
          cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 20 },
        },
      },
    };
  }

  const report = (extra: Partial<ScanOptions> = {}) => scanAnalytics(projectsDir, options(extra));
  const parsed = (): number =>
    new Set(opened.paths.filter((p) => p.endsWith('.jsonl') && p.startsWith(projectsDir))).size;
  const memoFiles = (): string[] =>
    (readdirSync(memoDir, { recursive: true }) as string[])
      .filter((name) => name.endsWith('.json'))
      .map((name) => join(memoDir, name));
  /** Отчёт без времени обхода: оно у двух обходов разное по определению. */
  const same = <T extends { scanDurationMs: number }>(value: T): Omit<T, 'scanDurationMs'> => {
    const { scanDurationMs: _ignored, ...rest } = value;
    return rest;
  };

  function populate(): { a: string; b: string; sub: string } {
    const a = write('proj-a/s1.jsonl', [
      { type: 'ai-title', sessionId: 's1', aiTitle: 'Первый разговор' },
      line({ session: 's1', second: 0, id: 'a1', tools: ['Read'], output: 5 }),
      line({ session: 's1', second: 1, id: 'a1', tools: ['Edit'], output: 40 }),
      line({ session: 's1', second: 60, id: 'a2', output: 70 }),
      line({ session: 's1', second: 90, id: 'old', legacy: true, input: 7 }),
      { type: 'user', sessionId: 's1', message: { content: 'без метки времени' } },
    ]);
    // Хвост без перевода строки — недописанная строка живой сессии.
    appendFileSync(a, '{"type":"assistant","timest');
    const sub = write('proj-a/s1/subagents/agent-1.jsonl', [
      line({ session: 's1', second: 30, id: 'sub1', tools: ['Grep'], output: 25 }),
    ]);
    const b = write('proj-b/s2.jsonl', [
      line({ session: 's2', second: 10, id: 'b1', cwd: '/work/b', model: 'claude-sonnet-5-5' }),
      line({ session: 's2', second: 4000, id: 'late', cwd: '/work/b' }),
    ]);
    return { a, b, sub };
  }

  it('второй обход неизменённых файлов не разбирает ни одного и даёт тот же отчёт', async () => {
    populate();
    const first = await report();
    expect(parsed()).toBe(3);

    opened.paths.length = 0;
    const second = await report();

    expect(parsed()).toBe(0);
    expect(same(second)).toEqual(same(first));
    expect(first.overall.requests).toBeGreaterThan(0);
  });

  it('отчёт с памятью совпадает с отчётом без неё — и с холодной, и с тёплой памятью', async () => {
    populate();
    const plain = await report({ memoDir: undefined });

    const cold = await report();
    const warm = await report();

    expect(same(cold)).toEqual(same(plain));
    expect(same(warm)).toEqual(same(plain));
    // Не пустой отчёт: заголовок, инструменты субагента и ответ без номеров дошли.
    expect(plain.recentSessions.find((s) => s.sessionId === 's1')).toMatchObject({
      title: 'Первый разговор',
      toolCalls: 3,
    });
  });

  it('файл с другим размером разбирается заново, остальные берутся из памяти', async () => {
    const { a } = populate();
    await report();

    appendFileSync(a, JSON.stringify(line({ session: 's1', second: 120, id: 'a3', input: 500 })));
    appendFileSync(a, '\n');
    opened.paths.length = 0;
    const next = await report();

    expect(parsed()).toBe(1);
    expect(opened.paths.every((p) => p === a)).toBe(true);
    expect(same(next)).toEqual(same(await report({ memoDir: undefined })));
  });

  it('файл с тем же размером, но другим временем изменения тоже разбирается заново', async () => {
    const { b } = populate();
    await report();
    const stamp = new Date(Date.now() - 5 * 60_000);

    utimesSync(b, stamp, stamp);
    opened.paths.length = 0;
    await report();

    expect(parsed()).toBe(1);
    expect(opened.paths.every((p) => p === b)).toBe(true);
  });

  it('другая версия формата — полный пересчёт, прежний каталог памяти убран', async () => {
    populate();
    await report();
    // Память прежней версии: каталог с чужим номером и файлы, записанные другой версией.
    const stale = join(memoDir, `v${MEMO_VERSION - 1}`, 'x');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'old.json'), '{}');
    for (const file of memoFiles()) {
      const memo = JSON.parse(readFileSync(file, 'utf8')) as { v: number };
      writeFileSync(file, JSON.stringify({ ...memo, v: MEMO_VERSION - 1 }));
    }

    opened.paths.length = 0;
    await report();
    expect(parsed()).toBe(3);

    opened.paths.length = 0;
    await report();
    expect(parsed()).toBe(0);
    expect(readdirSync(memoDir)).toEqual([`v${MEMO_VERSION}`]);
  });

  it('каталоги других источников, путей и версий, которыми месяц не пользовались, убираются, остальные остаются', async () => {
    populate();
    await report();
    const day = 24 * 3600_000;
    const old = new Date(Date.now() - 40 * day);
    const fresh = new Date(Date.now() - day);
    const make = (rel: string, when: Date, mark = true): string => {
      const dir = join(memoDir, rel);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'x.json'), '{}');
      if (mark) {
        writeFileSync(join(dir, '.used'), '');
        utimesSync(join(dir, '.used'), when, when);
      }
      utimesSync(dir, when, when);
      return dir;
    };
    const oldPath = make(`v${MEMO_VERSION}/claude-oldpath`, old);
    const noMark = make(`v${MEMO_VERSION}/qwen-nomark`, old, false);
    const otherCli = make(`v${MEMO_VERSION}/codex-recent`, fresh);
    make(`v${MEMO_VERSION + 1}/claude-x`, old);
    const newerUsed = make(`v${MEMO_VERSION + 2}/claude-x`, fresh);
    const older = make(`v${MEMO_VERSION - 1}/claude-x`, fresh);

    opened.paths.length = 0;
    await report();

    // Давно не использованные каталоги — прежний путь проектов, источник без метки, версия новее — убраны.
    for (const gone of [oldPath, noMark, join(memoDir, `v${MEMO_VERSION + 1}`), older])
      expect(existsSync(gone), gone).toBe(false);
    // Недавно использованные и свой каталог остались, свой не разбирался заново.
    expect(existsSync(otherCli)).toBe(true);
    expect(existsSync(newerUsed)).toBe(true);
    expect(parsed()).toBe(0);
    expect(existsSync(join(memoDir, `v${MEMO_VERSION}`, 'codex-recent', 'x.json'))).toBe(true);
    // Каждый обход помечает свой каталог как используемый.
    const own = readdirSync(join(memoDir, `v${MEMO_VERSION}`)).filter(
      (name) => name.startsWith('claude-') && name !== 'claude-oldpath',
    );
    expect(own).toHaveLength(1);
    expect(existsSync(join(memoDir, `v${MEMO_VERSION}`, own[0]!, '.used'))).toBe(true);
  });

  it('смена тарифа даёт новые деньги без повторного разбора: в памяти токены, не цены', async () => {
    write('proj-a/p.jsonl', [line({ session: 'p', second: 0, id: 'p1', input: 1_000_000 })]);
    const price = (input: number) => ({
      opus: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
    });

    const cheap = await report({ pricing: price(2) });
    opened.paths.length = 0;
    const dear = await report({ pricing: price(7) });

    expect(parsed()).toBe(0);
    expect(cheap.estimatedCost).toBeCloseTo(2, 9);
    expect(dear.estimatedCost).toBeCloseTo(7, 9);
    expect(dear.overall).toEqual(cheap.overall);
  });

  it('удалённый файл уходит из отчёта, его память — с диска', async () => {
    const { b } = populate();
    const before = await report();
    const filesBefore = memoFiles().length;

    rmSync(b);
    const after = await report();

    expect(after.scannedFiles).toBe(before.scannedFiles - 1);
    // Ответ `late` лежит за границей периода и в отчёт не входил: уходит один ответ.
    expect(after.overall.requests).toBe(before.overall.requests - 1);
    expect(after.byProject.map((p) => p.project)).not.toContain('/work/b');
    expect(memoFiles().length).toBe(filesBefore - 1);
  });

  it.each([
    ['оборванный JSON', (text: string) => text.slice(0, Math.floor(text.length / 2))],
    ['не тот вид данных', () => JSON.stringify({ v: MEMO_VERSION, answers: 'нет' })],
    [
      'индекс за пределами таблицы строк',
      (text: string) => text.replace(/"strings":\[[^\]]*\]/, '"strings":[]'),
    ],
    [
      'в таблице строк лишняя не строка',
      (text: string) => text.replace(/("strings":\[[^\]]*)\]/, '$1,7]'),
    ],
  ])(
    'повреждённая память (%s) — промах: файл разобран, память переписана',
    async (_name, spoil) => {
      populate();
      const plain = await report({ memoDir: undefined });
      await report();
      for (const file of memoFiles()) writeFileSync(file, spoil(readFileSync(file, 'utf8')));

      opened.paths.length = 0;
      const recovered = await report();
      expect(parsed()).toBe(3);
      expect(same(recovered)).toEqual(same(plain));

      opened.paths.length = 0;
      await report();
      expect(parsed()).toBe(0);
      // Память, а не её обломки: после записи читается как целая и без временных файлов.
      expect(
        readdirSync(memoDir, { recursive: true }).some((n) => String(n).endsWith('.tmp')),
      ).toBe(false);
    },
  );

  it('при равном выходе строк одного ответа в отчёт идёт последняя из них, с памятью и без неё', async () => {
    write('proj-t/t.jsonl', [
      line({ session: 't', second: 0, id: 't1', output: 10, input: 111 }),
      line({ session: 't', second: 1, id: 't1', output: 10, input: 222 }),
    ]);
    // Вход 222 + выход 10 + чтение кэша 100 + запись в кэш 50: считана вторая строка, не первая.
    for (const memo of [undefined, memoDir, memoDir]) {
      const result = await report({ memoDir: memo });
      expect(result.overall.requests).toBe(1);
      expect(result.overall.total).toBe(382);
    }
  });

  describe('граница периода между строками одного ответа', () => {
    // Ответ из двух строк: первая — раньше границы и с большим выходом, вторая — позже.
    const split = (): void => {
      write('proj-a/cut.jsonl', [
        line({ session: 'cut', second: 0, id: 'x', output: 10 }),
        line({ session: 'cut', second: 2, id: 'x', output: 4 }),
        line({ session: 'cut', second: 3000, id: 'tail', output: 1 }),
      ]);
    };

    it('отчёт с памятью совпадает с обходом без неё на любой границе', async () => {
      split();
      const bounds: Array<Partial<ScanOptions>> = [
        { since: BASE + 1000 }, // между строками: остаётся только вторая
        { until: BASE + 1000 }, // между строками с другой стороны: только первая
        { since: BASE + 2000 }, // граница ровно на метке второй строки
        { since: BASE - 5000, until: BASE + 5000 }, // обе строки внутри
        { since: BASE + 5000, until: BASE + 9000 }, // обе строки снаружи
      ];
      for (const extra of bounds) {
        const plain = await report({ ...extra, memoDir: undefined });
        const cold = await report(extra);
        const warm = await report(extra);
        expect(same(cold)).toEqual(same(plain));
        expect(same(warm)).toEqual(same(plain));
      }
    });

    it('в период попадает вторая строка, а не победитель всего файла', async () => {
      split();
      await report(); // память заполнена по всему файлу
      const cut = await report({ since: BASE + 1000, until: BASE + 5000 * 1000 });

      const session = cut.recentSessions.find((s) => s.sessionId === 'cut')!;
      expect(session.totals.output).toBe(4 + 1);
      expect(session.totals.requests).toBe(2);
    });
  });

  describe('параллельный разбор', () => {
    const pool = { parseThreads: 3, parseMinBytes: 1 };

    it('потоки заполняют память, а отчёт из неё тот же, что при разборе по одному', async () => {
      populate();
      const serial = await report({ memoDir: undefined });

      opened.paths.length = 0;
      const filled = await report(pool);
      // Транскрипты открывали потоки (в них подмены `fs` нет), а не основной поток обхода.
      expect(parsed()).toBe(0);
      expect(memoFiles()).toHaveLength(3);
      expect(same(filled)).toEqual(same(serial));

      // Второй обход ничего не разбирает: память, записанная потоками, годится как есть.
      opened.paths.length = 0;
      const warm = await report(pool);
      expect(parsed()).toBe(0);
      expect(same(warm)).toEqual(same(serial));
    });

    it('мелкий набор файлов потоками не разбирается: порог размера не пройден', async () => {
      populate();
      await report({ parseThreads: 3 });
      // Память записал сам обход, по одному файлу: открытия идут из основного потока.
      expect(parsed()).toBe(3);
      expect(memoFiles()).toHaveLength(3);
    });
  });

  describe('рабочий поток', () => {
    it('отчёт из потока тот же, что в процессе, и пришёл не из потока сервера', async () => {
      populate();
      const inProcess = await report({ memoDir: undefined });

      const result = await runScanInWorker(projectsDir, options({ memoDir: undefined }));

      expect(same(result.data)).toEqual(same(inProcess));
      expect(result.threadId).toBeGreaterThan(0);
    });

    it('поток пишет и читает ту же память', async () => {
      populate();
      await runScanInWorker(projectsDir, options());
      expect(memoFiles()).toHaveLength(3);

      opened.paths.length = 0;
      const warm = await report();
      expect(parsed()).toBe(0);
      expect(warm.overall.requests).toBeGreaterThan(0);
    });
  });
});
