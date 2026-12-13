import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPathKeyer, pathKey } from './paths.ts';

/**
 * Ключник пути на одно решение (ts-s-01f: проверка слов команды читала диск ~6 раз на слово —
 * 5 с из 90 цикла событий ядра). Ключ тот же, что у `pathKey`; каждое чтение диска — раз на путь.
 */

const reads = vi.hoisted(() => ({ real: 0, lstat: 0 }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const native = ((target: Parameters<typeof real.realpathSync.native>[0], ...rest: unknown[]) => {
    reads.real += 1;
    return (real.realpathSync.native as (...a: unknown[]) => string)(target, ...rest);
  }) as typeof real.realpathSync.native;
  const realpathSync = Object.assign(
    (...a: unknown[]) => (real.realpathSync as (...b: unknown[]) => string)(...a),
    { native },
  ) as typeof real.realpathSync;
  const lstatSync = ((...a: unknown[]) => {
    reads.lstat += 1;
    return (real.lstatSync as (...b: unknown[]) => unknown)(...a);
  }) as typeof real.lstatSync;
  return { ...real, default: { ...real, realpathSync, lstatSync }, realpathSync, lstatSync };
});

const root = mkdtempSync(join(tmpdir(), 'keyer-'));
const copy = join(root, 'Copy');
mkdirSync(join(copy, 'src', 'Deep'), { recursive: true });
writeFileSync(join(copy, 'src', 'File.ts'), '');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const total = (): number => reads.real + reads.lstat;

beforeEach(() => {
  reads.real = 0;
  reads.lstat = 0;
});

describe('createPathKeyer — the pathKey of one decision', () => {
  it('gives exactly the pathKey of every form: existing dir and file, missing tail, `..`, trailing separator, swapped case', () => {
    const forms = [
      copy,
      join(copy, 'src', 'File.ts'),
      join(copy, 'src', 'Deep'),
      join(copy, 'src', 'missing', 'Tail', 'x.ts'),
      join(copy, 'src', 'Deep', '..', 'File.ts'),
      `${join(copy, 'src')}${process.platform === 'win32' ? '\\' : '/'}`,
      join(copy.toUpperCase(), 'src', 'file.ts'),
      join(root, 'no-such', 'thing'),
    ];
    const keyOf = createPathKeyer();
    for (const form of forms) expect(keyOf(form), form).toBe(pathKey(form));
    // Вторая выдача из памяти — тот же ответ, а не ответ соседнего пути.
    for (const form of forms) expect(keyOf(form), form).toBe(pathKey(form));
  });

  it('reads the shared ancestor once: 20 missing words under the copy cost 2 reads each, not 6', () => {
    const words = Array.from({ length: 20 }, (_, i) => join(copy, `word${i}`));
    for (const word of words) pathKey(word);
    const fresh = total();
    reads.real = 0;
    reads.lstat = 0;
    const keyOf = createPathKeyer();
    for (const word of words) keyOf(word);
    const keyed = total();
    // Каждое слово: realpath и lstat самого слова (его нет); копия — realpath, lstat и проба регистра раз.
    expect(keyed).toBeLessThanOrEqual(2 * words.length + 4);
    expect(fresh).toBeGreaterThanOrEqual(5 * words.length);
  });

  it('a repeated path costs no read at all within one keyer', () => {
    const keyOf = createPathKeyer();
    keyOf(join(copy, 'src', 'File.ts'));
    const first = total();
    keyOf(join(copy, 'src', 'File.ts'));
    keyOf(join(copy, 'src', 'File.ts'));
    expect(first).toBeGreaterThan(0);
    expect(total()).toBe(first);
  });

  it('each keyer reads the disk anew: a link made between two keyers is followed by the second', () => {
    const link = join(root, 'link');
    const through = join(link, 'File.ts');
    const before = createPathKeyer();
    const unlinked = before(through);
    symlinkSync(join(copy, 'src'), link, 'junction');
    const after = createPathKeyer();
    expect(after(through)).toBe(pathKey(join(copy, 'src', 'File.ts')));
    expect(after(through)).not.toBe(unlinked);
    // Первый ключник своё решение не меняет: он видел диск до ссылки.
    expect(before(through)).toBe(unlinked);
  });
});
