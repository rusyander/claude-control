import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  catalogModelSchema,
  estimateTokensPerSec,
  fitModel,
  quantPleOf,
  withQuant,
  type CatalogModel,
  type HardwareGpu,
} from '@agentdeck/contracts/local-models';
import { buildCustomModel } from './custom.ts';
import type { FetchLike } from './download.ts';
import {
  downloadModelParts,
  listRepoFiles,
  modelFilePath,
  partsOf,
  quantIdOf,
  quantsOf,
  splitOf,
  validRepoFile,
  type HfFile,
} from './hf.ts';
import type { JobHandle } from './jobs.ts';
import { localPaths, updateState } from './paths.ts';
import { loadCatalog, createLocalModels } from './service.ts';
import { fakeCoreHold } from './__fixtures__/fake-core-hold.ts';
import { MTP_SAFE_BUILD } from './runtime.ts';

/**
 * Квантования, разрезанные на файлы `-0000N-of-0000M` и лежащие по папкам (так выложен
 * unsloth/Qwen4-35B-A3B-GGUF). Сервис, дерево репозитория и диск — настоящие; подменены
 * только сеть (Hugging Face) и запуск процесса сервера.
 */

interface Stubs {
  ggufBuffer: (options?: Record<string, unknown>) => Buffer;
  fakeNet: (spec: Record<string, unknown>) => {
    fetchImpl: FetchLike;
    requests: { url: string; range?: string }[];
  };
}
const REPO = resolve(import.meta.dirname, '..', '..', '..', '..', '..');
const stubs = (await import(
  pathToFileURL(join(REPO, 'tools', 'qa', 'stub-llama.mjs')).href
)) as Stubs;

const TAG = 'qwen4:35b-a3b';
const PORT = 11_498;
const BINARY = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';

let root: string;
let up: boolean;
let spawned: { args: string[] }[];

const ENV = (): NodeJS.ProcessEnv => ({
  AGENTDECK_LOCAL_MODELS_DIR: join(root, 'lm'),
  PATH: '',
  LOCALAPPDATA: join(root, 'appdata'),
  ProgramFiles: join(root, 'programs'),
  HOME: root,
  USERPROFILE: root,
});

/** Сеть до llama-server: жив, пока `up`; остальные хосты отвечает сеть Hugging Face. */
function routed(hf: FetchLike): FetchLike {
  return async (input, init) => {
    const url = String(input);
    if (!url.startsWith(`http://127.0.0.1:${PORT}`)) return hf(url, init);
    if (!up) throw new TypeError('fetch failed');
    if (url.endsWith('/health')) return Response.json({ status: 'ok' });
    return new Response('{}', { status: 404 });
  };
}

function service(hf: FetchLike) {
  return createLocalModels({
    appRoot: root,
    env: ENV(),
    port: PORT,
    fetchImpl: routed(hf),
    run: async (cmd) => {
      // Простой 4090: свободно 22868 из 24564 МиБ.
      if (cmd === 'nvidia-smi') return 'NVIDIA GeForce RTX 4090, 24564, 22868\n';
      throw new Error(`no ${cmd}`);
    },
    hold: fakeCoreHold({
      hold: ({ flags }) => {
        spawned.push({ args: flags });
        up = true;
        return 4242;
      },
      release: () => {
        up = false;
      },
    }),
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cc-local-split-'));
  spawned = [];
  up = false;
  const paths = localPaths(root, ENV());
  // Сборка сервера на месте: скачивание модели не должно ставить свою.
  const runtimeDir = join(paths.runtime, `llama-b${MTP_SAFE_BUILD}`);
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, BINARY), '');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Дескриптор прогресса без очереди работ: что вызвали, то и записали. */
function handleOf(): { handle: JobHandle; progress: Record<string, unknown>[] } {
  const progress: Record<string, unknown>[] = [];
  const handle = {
    job: {},
    signal: new AbortController().signal,
    progress: (update: Record<string, unknown>) => progress.push(update),
  } as unknown as JobHandle;
  return { handle, progress };
}

const buf = (size: number, fill: number): Buffer => Buffer.alloc(size, fill);

/** Дерево, как у unsloth/Qwen4-35B-A3B-GGUF: папки квантований, голова MTP, проектор, служебное. */
function unslothLike(): Record<string, Buffer> {
  return {
    'UD-IQ1_S/Q-UD-IQ1_S-00001-of-00002.gguf': buf(300, 1),
    'UD-IQ1_S/Q-UD-IQ1_S-00002-of-00002.gguf': buf(120, 2),
    'UD-IQ4_XS/Q-UD-IQ4_XS-00001-of-00002.gguf': buf(500, 3),
    'UD-IQ4_XS/Q-UD-IQ4_XS-00002-of-00002.gguf': buf(120, 4),
    'Q8_0/Q-Q8_0-00001-of-00002.gguf': buf(900, 5),
    'Q8_0/Q-Q8_0-00002-of-00002.gguf': buf(210, 6),
    'MTP/mtp-Q-Q8_0.gguf': buf(77, 7),
    'BF16/Q-BF16-00001-of-00003.gguf': buf(40, 8),
    'BF16/Q-BF16-00002-of-00003.gguf': buf(41, 8),
    'BF16/Q-BF16-00003-of-00003.gguf': buf(42, 8),
    // Набор без второй части: скачать его нельзя — квантованием он не считается.
    'UD-Q3_K_M/Q-UD-Q3_K_M-00001-of-00002.gguf': buf(60, 9),
    'mmproj-F16.gguf': buf(30, 1),
    'imatrix_unsloth.gguf_file': buf(20, 1),
    'engram/Q-engram-Q5_1.gguf_file': buf(25, 1),
  };
}

const asFiles = (tree: Record<string, Buffer>): HfFile[] =>
  Object.entries(tree).map(([path, data]) => ({ path, size: data.length, sha256: '' }));

describe('квантование из нескольких файлов', () => {
  describe('загрузка и установка', () => {
    it('quantsOf собирает части, отсекает MTP, неполные наборы и одиночный дубль', () => {
      const quants = quantsOf(asFiles(unslothLike()));
      // От меньшего к большему по сумме частей: 123, 420, 620, 1110.
      expect(quants.map((quant) => quant.id)).toEqual(['BF16', 'UD-IQ1_S', 'UD-IQ4_XS', 'Q8_0']);
      expect(quants.map((quant) => quant.sizeBytes)).toEqual([123, 420, 620, 1110]);
      const byId = Object.fromEntries(quants.map((quant) => [quant.id, quant]));
      // `Q8_0` — набор из двух частей, а не 77-байтная голова MTP с тем же именем квантования.
      expect(byId['Q8_0']).toMatchObject({
        file: 'Q8_0/Q-Q8_0-00001-of-00002.gguf',
        sizeBytes: 1110,
        parts: [
          { file: 'Q8_0/Q-Q8_0-00001-of-00002.gguf', sizeBytes: 900 },
          { file: 'Q8_0/Q-Q8_0-00002-of-00002.gguf', sizeBytes: 210 },
        ],
      });
      expect(byId['UD-IQ1_S']).toMatchObject({
        file: 'UD-IQ1_S/Q-UD-IQ1_S-00001-of-00002.gguf',
        sizeBytes: 420,
      });
      expect(byId['BF16']?.parts).toHaveLength(3);
      expect(byId['BF16']?.sizeBytes).toBe(123);
      expect(byId['UD-Q3_K_M']).toBeUndefined();
      expect(partsOf(byId['UD-IQ1_S'] ?? { file: '' })).toEqual([
        'UD-IQ1_S/Q-UD-IQ1_S-00001-of-00002.gguf',
        'UD-IQ1_S/Q-UD-IQ1_S-00002-of-00002.gguf',
      ]);
      expect(quantIdOf('MTP/mtp-Q-Q8_0.gguf')).toBeUndefined();
      expect(quantIdOf('Q8_0/Q-Q8_0-00001-of-00002.gguf')).toBeUndefined();
      expect(splitOf('Q8_0/Q-Q8_0-00002-of-00002.gguf')).toEqual({
        stem: 'Q8_0/Q-Q8_0',
        index: 2,
        count: 2,
      });
    });

    it('одиночный файл корня и набор из папки с одной меткой: одиночный главнее', () => {
      const quants = quantsOf(
        asFiles({
          'Q-Q4_K_M.gguf': buf(700, 1),
          'Q4_K_M/Q-Q4_K_M-00001-of-00002.gguf': buf(300, 1),
          'Q4_K_M/Q-Q4_K_M-00002-of-00002.gguf': buf(200, 1),
        }),
      );
      expect(quants).toHaveLength(1);
      expect(quants[0]).toMatchObject({ id: 'Q4_K_M', file: 'Q-Q4_K_M.gguf', sizeBytes: 700 });
      expect(quants[0]?.parts).toBeUndefined();
    });

    it('custom: у репозитория с разрезанным квантованием в записи остаются все части', async () => {
      const first = stubs.ggufBuffer({ nextn: 1, padBytes: 256 });
      const net = stubs.fakeNet({
        repos: {
          'o/split': {
            'Q4_K_M/M-Q4_K_M-00001-of-00002.gguf': first,
            'Q4_K_M/M-Q4_K_M-00002-of-00002.gguf': buf(90, 3),
          },
        },
      });
      const model = await buildCustomModel('o/split', net.fetchImpl);
      const parsed = catalogModelSchema.parse(model);
      expect(parsed.quants).toHaveLength(1);
      expect(parsed.quants[0]?.parts?.map((part) => part.sizeBytes)).toEqual([first.length, 90]);
      expect(parsed.quants[0]?.sizeBytes).toBe(first.length + 90);
      expect(parsed.sizeBytes).toBe(first.length + 90);
    });

    it('listRepoFiles идёт рекурсивно и по страницам', async () => {
      const tree = unslothLike();
      const net = stubs.fakeNet({ repos: { 'o/m': tree }, pageSize: 4 });
      const files = await listRepoFiles('o/m', net.fetchImpl);
      expect(files.map((file) => file.path).sort()).toEqual(Object.keys(tree).sort());
      const asked = net.requests.map((request) => request.url);
      expect(asked.length).toBeGreaterThan(3);
      expect(asked.every((url) => url.includes('recursive=true'))).toBe(true);
      expect(asked.some((url) => url.includes('cursor=4'))).toBe(true);
      // Без рекурсии корень отдаёт только папки: проверка, что заглушка не поддакивает.
      const flat = await (
        await net.fetchImpl('https://huggingface.co/api/models/o/m/tree/main')
      ).json();
      expect((flat as { type: string }[]).some((entry) => entry.type === 'directory')).toBe(true);
    });

    it('ссылка на следующую страницу с чужого хоста не берётся', async () => {
      const asked: string[] = [];
      const fetchImpl: FetchLike = async (url) => {
        asked.push(url);
        return Response.json([{ type: 'file', path: 'a-Q4_K_M.gguf', size: 5 }], {
          headers: { link: '<https://evil.example/next>; rel="next"' },
        });
      };
      const files = await listRepoFiles('o/m', fetchImpl);
      expect(files).toHaveLength(1);
      expect(asked).toHaveLength(1);
    });

    it('докачка доходит только до недостающей части, прогресс считается по сумме', async () => {
      const paths = localPaths(root, {});
      const part1 = buf(3000, 1);
      const part2 = buf(2000, 2);
      const names = ['Q/M-Q-00001-of-00002.gguf', 'Q/M-Q-00002-of-00002.gguf'];
      const net = stubs.fakeNet({
        repos: { 'o/m': { [names[0] ?? '']: part1, [names[1] ?? '']: part2 } },
      });
      const dest1 = modelFilePath(paths, 'o/m', names[0] ?? '');
      const dest2 = modelFilePath(paths, 'o/m', names[1] ?? '');
      mkdirSync(join(dest1, '..'), { recursive: true });
      writeFileSync(dest1, part1);
      writeFileSync(`${dest2}.part`, part2.subarray(0, 800));
      const { handle, progress } = handleOf();
      const done = await downloadModelParts({
        paths,
        repo: 'o/m',
        files: names,
        handle,
        fetchImpl: net.fetchImpl,
      });
      expect(done).toEqual([dest1, dest2]);
      expect(statSync(dest2).size).toBe(2000);
      expect(existsSync(`${dest2}.part`)).toBe(false);
      const fetched = net.requests.filter((request) => request.url.includes('/resolve/'));
      expect(
        fetched.map((request) => [request.url.split('/resolve/main/')[1], request.range]),
      ).toEqual([[names[1], 'bytes=800-']]);
      expect(progress.find((update) => update['phase'] === 'pull')).toMatchObject({
        totalBytes: 5000,
      });
      const last = progress.filter((update) => update['doneBytes'] !== undefined).at(-1);
      expect(last).toMatchObject({ doneBytes: 5000 });
    });

    it('испорченная вторая часть удаляется, первая остаётся', async () => {
      const paths = localPaths(root, {});
      const names = ['Q/M-Q-00001-of-00002.gguf', 'Q/M-Q-00002-of-00002.gguf'];
      const part2 = buf(1500, 2);
      const net = stubs.fakeNet({
        repos: { 'o/m': { [names[0] ?? '']: buf(1000, 1), [names[1] ?? '']: part2 } },
      });
      // Вторую часть сервер отдаёт того же размера, но другими байтами: сумма из дерева не сойдётся.
      const tampered: FetchLike = async (url, init) =>
        url.endsWith('00002-of-00002.gguf') && url.includes('/resolve/')
          ? new Response(buf(1500, 9), { status: 200, headers: { 'content-length': '1500' } })
          : net.fetchImpl(url, init);
      const { handle } = handleOf();
      await expect(
        downloadModelParts({ paths, repo: 'o/m', files: names, handle, fetchImpl: tampered }),
      ).rejects.toMatchObject({ messageCode: 'local-checksum-mismatch' });
      expect(existsSync(modelFilePath(paths, 'o/m', names[0] ?? ''))).toBe(true);
      expect(existsSync(modelFilePath(paths, 'o/m', names[1] ?? ''))).toBe(false);
    });

    it('части нет в дереве или у неё нет суммы — отказ до записи', async () => {
      const paths = localPaths(root, {});
      const names = ['Q/M-Q-00001-of-00002.gguf', 'Q/M-Q-00002-of-00002.gguf'];
      const missing = stubs.fakeNet({ repos: { 'o/m': { [names[0] ?? '']: buf(100, 1) } } });
      await expect(
        downloadModelParts({
          paths,
          repo: 'o/m',
          files: names,
          handle: handleOf().handle,
          fetchImpl: missing.fetchImpl,
        }),
      ).rejects.toMatchObject({ messageCode: 'local-asset-missing' });
      const noSum = stubs.fakeNet({
        repos: {
          'o/m': {
            [names[0] ?? '']: buf(100, 1),
            [names[1] ?? '']: { data: buf(50, 2), noLfs: true },
          },
        },
      });
      await expect(
        downloadModelParts({
          paths,
          repo: 'o/m',
          files: names,
          handle: handleOf().handle,
          fetchImpl: noSum.fetchImpl,
        }),
      ).rejects.toMatchObject({ messageCode: 'local-checksum-missing' });
      // Ни файла, ни хвоста, ни даже папки квантования.
      expect(existsSync(paths.models) ? readdirSync(paths.models) : []).toEqual([]);
      expect(
        [...missing.requests, ...noSum.requests].some((request) =>
          request.url.includes('/resolve/'),
        ),
      ).toBe(false);
    });

    it('путь с «..», с двумя папками и с обратной чертой отклонён до запроса', async () => {
      const paths = localPaths(root, {});
      const net = stubs.fakeNet({ repos: { 'o/m': {} } });
      for (const file of ['../x.gguf', 'a/../b.gguf', 'a/b/c.gguf', '/abs.gguf', 'a\\b.gguf'])
        await expect(
          downloadModelParts({
            paths,
            repo: 'o/m',
            files: [file],
            handle: handleOf().handle,
            fetchImpl: net.fetchImpl,
          }),
        ).rejects.toMatchObject({ messageCode: 'local-model-unknown' });
      expect(net.requests).toHaveLength(0);
      expect(validRepoFile('o/m', 'UD-IQ1_S/Q-UD-IQ1_S-00001-of-00002.gguf')).toBe(true);
    });

    describe('модель из двух частей в сервисе', () => {
      const QUANT = 'UD-IQ1_S';
      const FIRST = `${QUANT}/Qwen4-35B-A3B-${QUANT}-00001-of-00002.gguf`;
      const SECOND = `${QUANT}/Qwen4-35B-A3B-${QUANT}-00002-of-00002.gguf`;

      async function pulled() {
        const model = loadCatalog().models.find((item) => item.tag === TAG);
        if (!model) throw new Error('Qwen4 35B-A3B не в каталоге');
        const part1 = stubs.ggufBuffer({ nextn: 1, padBytes: 2048 });
        const part2 = buf(1024, 5);
        const net = stubs.fakeNet({ repos: { [model.repo]: { [FIRST]: part1, [SECOND]: part2 } } });
        const local = service(net.fetchImpl);
        const job = local.pull({ tag: TAG, quant: QUANT });
        let final = job;
        for (let i = 0; i < 300; i += 1) {
          final = (await local.describe()).jobs.find((item) => item.id === job.id) ?? final;
          if (final.state !== 'running') break;
          await new Promise((r) => setTimeout(r, 30));
        }
        expect({ state: final.state, error: final.error }).toEqual({
          state: 'done',
          error: undefined,
        });
        return { local, model, part1, part2, net };
      }

      it('скачана: установлена по сумме, сервер получает первую часть, удаление стирает обе и папку', async () => {
        const { local, model, part1, part2 } = await pulled();
        const paths = localPaths(root, ENV());
        const dest1 = modelFilePath(paths, model.repo, FIRST);
        const dest2 = modelFilePath(paths, model.repo, SECOND);
        const total = part1.length + part2.length;

        const info = (await local.describe()).installed.find((item) => item.tag === TAG);
        expect(info?.quant).toBe(QUANT);
        expect(info?.sizeBytes).toBe(total);
        expect(info?.files).toEqual([
          expect.objectContaining({ quant: QUANT, sizeBytes: total, freesBytes: total }),
        ]);

        const server = await local.startServer({ tag: TAG, quant: QUANT });
        const args = spawned[0]?.args ?? [];
        expect(args[args.indexOf('-m') + 1]).toBe(dest1);
        expect(args.join(' ')).not.toContain('00002-of');
        expect(args).not.toContain('-ot');
        expect(args).not.toContain('--override-tensor');
        expect(server.running).toBe(true);

        up = false;
        await local.stopServer();
        const removed = await local.remove(TAG, QUANT);
        expect(removed.removed).toEqual([QUANT]);
        expect(removed.freedBytes).toBe(total);
        expect(existsSync(dest1)).toBe(false);
        expect(existsSync(dest2)).toBe(false);
        expect(existsSync(join(dest1, '..'))).toBe(false);
        local.shutdown();
      });

      it('недокачано: первая часть на месте, у второй хвост — удаление убирает всё, папка уходит', async () => {
        const { local, model, part1, part2 } = await pulled();
        const paths = localPaths(root, ENV());
        const dest1 = modelFilePath(paths, model.repo, FIRST);
        const dest2 = modelFilePath(paths, model.repo, SECOND);
        // Вторая часть оборвалась: целого файла нет, остался хвост.
        rmSync(dest2);
        writeFileSync(`${dest2}.part`, part2.subarray(0, 100));
        expect((await local.describe()).installed.find((item) => item.tag === TAG)).toBeUndefined();
        const removed = await local.remove(TAG, QUANT);
        expect(removed.freedBytes).toBe(part1.length + 100);
        expect(existsSync(dest1)).toBe(false);
        expect(existsSync(`${dest2}.part`)).toBe(false);
        expect(existsSync(join(dest1, '..'))).toBe(false);
        local.shutdown();
      });

      it('на диске одна первая часть — квантование не установлено', async () => {
        const { local, model, part2 } = await pulled();
        const paths = localPaths(root, ENV());
        rmSync(modelFilePath(paths, model.repo, SECOND));
        const info = (await local.describe()).installed.find((item) => item.tag === TAG);
        expect(info).toBeUndefined();
        expect(part2.length).toBeGreaterThan(0);
        local.shutdown();
      });
    });
  });

  describe('таблица вложений по слоям', () => {
    it('загруженная модель с таблицей вложений читается на карте без неё', async () => {
      // Запись «своей» модели с теми же полями, что у каталога: таблица — часть второго файла.
      const part1 = stubs.ggufBuffer({ nextn: 1, padBytes: 2048 });
      const ple = 1024;
      const part2 = buf(ple, 5);
      const quantId = 'Q4_K_M';
      const first = `${quantId}/M-${quantId}-00001-of-00002.gguf`;
      const second = `${quantId}/M-${quantId}-00002-of-00002.gguf`;
      const paths = localPaths(root, ENV());
      updateState(paths, (state) => {
        state.custom['hf:o/ple'] = {
          tag: 'hf:o/ple',
          title: 'ple',
          family: 'custom',
          coding: 'general',
          repo: 'o/ple',
          quants: [
            {
              id: quantId,
              file: first,
              sizeBytes: part1.length + part2.length,
              parts: [
                { file: first, sizeBytes: part1.length },
                { file: second, sizeBytes: part2.length },
              ],
              pleBytes: ple,
            },
          ],
          defaultQuant: quantId,
          paramsB: 10,
          activeParamsB: 2,
          pleParamsB: 4,
          arch: { layers: 4, kvLayers: 4, kvHeads: 2, headDim: 64 },
          contextMax: 32_768,
          mtp: true,
          agentic: true,
          custom: true,
        };
      });
      for (const [file, data] of [
        [first, part1],
        [second, part2],
      ] as const) {
        const dest = modelFilePath(paths, 'o/ple', file);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, data);
      }
      const local = service(stubs.fakeNet({}).fetchImpl);
      const server = await local.startServer({ tag: 'hf:o/ple', quant: quantId });
      expect(server.loaded).toHaveLength(1);
      // Видеопамять — вес без ленивой таблицы: первый файл, а не сумма двух.
      expect(server.loaded[0]?.sizeBytes).toBe(part1.length);
      expect(server.loaded[0]?.sizeBytes).not.toBe(part1.length + part2.length);
      local.shutdown();
    });

    const GIB = 1024 ** 3;
    const gpu: HardwareGpu = {
      vendor: 'nvidia',
      name: 'test 16',
      vramGb: 16,
      freeGb: 15,
      bandwidthGbs: 1000,
      bandwidthFrom: 'table',
    };
    const base = {
      tag: 'x:ple',
      title: 'x',
      family: 'x',
      coding: 'general',
      repo: 'o/x',
      defaultQuant: 'A',
      paramsB: 40,
      activeParamsB: 3,
      pleParamsB: 10,
      arch: { layers: 8, kvLayers: 2, kvHeads: 2, headDim: 128 },
      contextMax: 131_072,
      agentic: true,
    };
    const withPle: CatalogModel = catalogModelSchema.parse({
      ...base,
      quants: [
        {
          id: 'A',
          file: 'A/x-A-00001-of-00002.gguf',
          sizeBytes: 20 * GIB,
          parts: [
            { file: 'A/x-A-00001-of-00002.gguf', sizeBytes: 12 * GIB },
            { file: 'A/x-A-00002-of-00002.gguf', sizeBytes: 8 * GIB },
          ],
          pleBytes: 8 * GIB,
        },
        { id: 'B', file: 'x-B.gguf', sizeBytes: 10 * GIB },
      ],
    });
    const withoutPle: CatalogModel = catalogModelSchema.parse({
      ...base,
      quants: [{ id: 'A', file: 'x-A.gguf', sizeBytes: 20 * GIB }],
    });

    it('в память карты и оперативную не входит: тот же файл с таблицей лезет, без неё — нет', () => {
      const fit = fitModel(withPle, gpu, 64);
      const plain = fitModel(withoutPle, gpu, 64);
      expect(fit.level).toBe('gpu');
      expect(plain.level).toBe('partial');
      // Нужно ровно на таблицу меньше.
      expect(fit.needGb).toBeLessThan(plain.needGb);
      const [low] = estimateTokensPerSec(withPle, gpu);
      const [plainLow] = estimateTokensPerSec(withoutPle, gpu);
      expect(low).toBeGreaterThan(plainLow);
      // Диск считается целиком: размер скачивания таблицу сохраняет.
      expect(withPle.sizeBytes).toBe(20 * GIB);
    });

    it('withQuant несёт таблицу выбранного квантования и снимает у квантования без неё', () => {
      expect(quantPleOf(withPle, 'A')).toBe(8 * GIB);
      expect(quantPleOf(withPle, 'B')).toBe(0);
      expect(withQuant(withPle, 'A').pleBytes).toBe(8 * GIB);
      const plain = withQuant(withPle, 'B');
      expect(plain.sizeBytes).toBe(10 * GIB);
      expect('pleBytes' in plain).toBe(false);
      // Квантование без таблицы вычитать из размера ничего не должно.
      expect(fitModel(withPle, gpu, 64, 'B').needGb).toBeCloseTo(
        fitModel({ ...withoutPle, sizeBytes: 10 * GIB }, gpu, 64).needGb,
        6,
      );
    });
  });

  describe('квантование только в репозитории', () => {
    it('BF16 вне каталога подбирается по своему размеру, а не по размеру умолчания', async () => {
      const model = loadCatalog().models.find((item) => item.tag === TAG);
      if (!model) throw new Error('Qwen4 35B-A3B не в каталоге');
      const base = model.quants.find((quant) => quant.id === model.defaultQuant);
      if (!base?.parts) throw new Error('умолчание Qwen4 — из частей');
      const GB37 = 37_000_000_000;
      const entry = (path: string, size: number, n: number) => ({
        type: 'file',
        path,
        size: 135,
        lfs: { oid: n.toString(16).padStart(64, '0'), size },
      });
      // Дерево отдаётся с настоящими размерами: буфер на 112 ГБ в тесте не собрать.
      const tree = [
        ...base.parts.map((part, i) => entry(part.file, part.sizeBytes, i + 1)),
        entry('BF16/Qwen4-35B-A3B-BF16-00001-of-00003.gguf', GB37, 7),
        entry('BF16/Qwen4-35B-A3B-BF16-00002-of-00003.gguf', GB37, 8),
        entry('BF16/Qwen4-35B-A3B-BF16-00003-of-00003.gguf', GB37, 9),
      ];
      const hf: FetchLike = async (input) =>
        String(input).includes(`/api/models/${model.repo}/tree/main`)
          ? Response.json(tree)
          : new Response('not found', { status: 404 });
      const info = await service(hf).quants(TAG);
      const bf16 = info.rows.find((row) => row.id === 'BF16');
      const own = info.rows.find((row) => row.id === model.defaultQuant);
      expect(bf16?.sizeBytes).toBe(3 * GB37);
      expect(bf16?.fit.needGb).toBeGreaterThan(100);
      expect(bf16?.fit.level).not.toBe('gpu');
      expect(own?.fit.needGb).toBeLessThan(bf16?.fit.needGb ?? 0);
    });
  });

  describe('каталог', () => {
    it('согласован: метки, части, суммы и таблица вложений', () => {
      for (const model of loadCatalog().models) {
        const ids = model.quants.map((quant) => quant.id);
        expect(new Set(ids).size, `${model.tag}: метки неповторимы`).toBe(ids.length);
        expect(ids, `${model.tag}: квантование по умолчанию`).toContain(model.defaultQuant);
        for (const quant of model.quants) {
          const where = `${model.tag}/${quant.id}`;
          for (const file of partsOf(quant))
            expect(validRepoFile(model.repo, file), `${where}: путь ${file}`).toBe(true);
          if (quant.parts) {
            expect(quant.parts.length, `${where}: частей`).toBeGreaterThanOrEqual(2);
            expect(quant.parts[0]?.file, `${where}: первая часть = file`).toBe(quant.file);
            expect(
              quant.parts.reduce((sum, part) => sum + part.sizeBytes, 0),
              `${where}: сумма частей`,
            ).toBe(quant.sizeBytes);
            const splits = quant.parts.map((part) => splitOf(part.file));
            expect(splits.every(Boolean), `${where}: имена частей`).toBe(true);
            expect(splits.map((split) => split?.index)).toEqual(
              quant.parts.map((_, index) => index + 1),
            );
            expect(new Set(splits.map((split) => `${split?.stem}|${split?.count}`)).size).toBe(1);
            expect(splits[0]?.count, `${where}: «из N»`).toBe(quant.parts.length);
          }
          if (quant.pleBytes !== undefined)
            expect(quant.pleBytes, `${where}: таблица меньше файла`).toBeLessThan(quant.sizeBytes);
        }
        // Поле модели и поле каждого квантования идут парой: таблица есть везде или нигде.
        const withTable = model.quants.filter((quant) => quant.pleBytes !== undefined).length;
        expect(
          model.pleParamsB !== undefined ? withTable === model.quants.length : withTable === 0,
          `${model.tag}: pleParamsB ⇔ pleBytes у каждого квантования`,
        ).toBe(true);
      }
      const qwen4 = loadCatalog().models.find((model) => model.tag === TAG);
      expect(qwen4?.quants).toHaveLength(22);
      expect(qwen4?.defaultQuant).toBe('UD-IQ4_XS');
      expect(qwen4?.sizeBytes).toBe(32_036_540_704);
    });
  });
});
