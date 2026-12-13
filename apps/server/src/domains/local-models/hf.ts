import { join } from 'node:path';
import type { ModelQuant } from '@agentdeck/contracts/local-models';
import { downloadResumable, verifySha256, type FetchLike } from './download.ts';
import { localError } from './errors.ts';
import type { JobHandle } from './jobs.ts';
import type { LocalPaths } from './paths.ts';

/**
 * Hugging Face: какие GGUF есть в репозитории и как их скачать.
 *
 * Список квантований берётся из дерева репозитория, а не из каталога: файл
 * могли переименовать или выложить новое квантование уже после того, как
 * каталог сверили. Контрольная сумма — `lfs.oid` файла в том же ответе (для LFS
 * это sha256 содержимого), а не файл рядом.
 */

export const HF_ORIGIN = 'https://huggingface.co';

const REPO_PATTERN = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;
// Не больше одной папки: квантования Unsloth лежат в `<квантование>/…-00001-of-00002.gguf`.
// Каждый сегмент начинается с буквы или цифры, поэтому `..`, ведущий `/` и `\` не проходят.
const FILE_PATTERN = /^(?:[A-Za-z0-9][\w.+-]*\/)?[A-Za-z0-9][\w.+-]*\.gguf$/;

/** Репозиторий и файл — только то, что бывает у настоящих: из них строится путь на диске. */
export function validRepoFile(repo: string, file: string): boolean {
  return REPO_PATTERN.test(repo) && FILE_PATTERN.test(file) && !repo.includes('..');
}

export interface HfFile {
  path: string;
  size: number;
  /** sha256 содержимого (LFS `oid`); пусто — файл не в LFS, суммы нет. */
  sha256: string;
}

/** Квантование репозитория; у разрезанного на файлы — все части по порядку. */
export type RepoQuant = ModelQuant & {
  sha256: string;
  parts?: { file: string; sizeBytes: number }[];
};

const QUANT_PATTERN =
  /-((?:UD-)?(?:IQ\d(?:_[A-Z]+)?|Q\d(?:_[A-Z0-9]+)*|BF16|F16|F32|MXFP4(?:_MOE)?))\.gguf$/i;

/**
 * Не веса модели: проектор, imatrix и черновая голова MTP. Без `mtp` файл
 * `MTP/mtp-…-Q8_0.gguf` занял бы метку `Q8_0` настоящего квантования.
 */
const NOT_WEIGHTS = /^(mmproj|imatrix|mtp)/i;

/**
 * Метка квантования по имени файла (путь с папкой — по последнему сегменту); не веса
 * одним файлом (проектор, части, imatrix, голова MTP) — `undefined`.
 */
export function quantIdOf(file: string): string | undefined {
  if (file.split('/').some((segment) => NOT_WEIGHTS.test(segment))) return undefined;
  return QUANT_PATTERN.exec(file.slice(file.lastIndexOf('/') + 1))?.[1];
}

const SPLIT_PATTERN = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/;

/** Часть разрезанного GGUF: общее начало имени, номер части (с 1) и сколько частей всего. */
export function splitOf(path: string): { stem: string; index: number; count: number } | undefined {
  const match = SPLIT_PATTERN.exec(path);
  if (!match) return undefined;
  return { stem: match[1] ?? '', index: Number(match[2]), count: Number(match[3]) };
}

/** Страниц дерева не больше: в репозитории моделей их единицы, предел — от зацикленной ссылки. */
const MAX_TREE_PAGES = 20;

/**
 * Файлы репозитория: дерево `main` целиком, с папками (`recursive`) и по страницам
 * (заголовок `Link: <…>; rel="next"`). Без `recursive` Hugging Face отдаёт только корень,
 * а квантования Unsloth лежат по папкам.
 */
export async function listRepoFiles(repo: string, fetchImpl: FetchLike = fetch): Promise<HfFile[]> {
  if (!REPO_PATTERN.test(repo))
    throw localError('local-model-unknown', `репозиторий ${repo} назван неверно`, { tag: repo });
  const files: HfFile[] = [];
  let url: string | undefined = `${HF_ORIGIN}/api/models/${repo}/tree/main?recursive=true`;
  for (let page = 0; url && page < MAX_TREE_PAGES; page += 1) {
    const response = await fetchImpl(url, { headers: { 'user-agent': 'agentdeck' } });
    if (!response.ok)
      throw localError('local-download-http', `Hugging Face ответил ${response.status}`, {
        status: response.status,
      });
    const tree = (await response.json()) as {
      type: string;
      path: string;
      size?: number;
      lfs?: { oid?: string; size?: number };
    }[];
    for (const entry of tree)
      if (entry.type === 'file')
        files.push({
          path: entry.path,
          size: entry.lfs?.size ?? entry.size ?? 0,
          sha256: entry.lfs?.oid?.toLowerCase() ?? '',
        });
    // Следующая страница — только с самого Hugging Face: ссылку из ответа нельзя вести куда угодно.
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
    url = next?.startsWith(`${HF_ORIGIN}/`) ? next : undefined;
  }
  return files;
}

/**
 * Квантования репозитория, от меньшего к большему. Разрезанное на файлы
 * (`…-00001-of-00002.gguf`) — одна строка: первая часть, сумма размеров и все части;
 * набор без одной из частей не квантование — скачать его нельзя.
 */
export function quantsOf(files: HfFile[]): RepoQuant[] {
  const single = new Map<string, RepoQuant>();
  const sets = new Map<string, { id: string; items: Map<number, HfFile>; count: number }>();
  for (const file of files) {
    if (file.size <= 0 || !FILE_PATTERN.test(file.path)) continue;
    const split = splitOf(file.path);
    if (split) {
      const id = quantIdOf(`${split.stem}.gguf`);
      if (!id) continue;
      const key = `${split.stem}|${split.count}`;
      const set = sets.get(key) ?? { id, items: new Map<number, HfFile>(), count: split.count };
      set.items.set(split.index, file);
      sets.set(key, set);
      continue;
    }
    const id = quantIdOf(file.path);
    if (id && !single.has(id))
      single.set(id, { id, file: file.path, sizeBytes: file.size, sha256: file.sha256 });
  }
  const quants = new Map(single);
  for (const set of sets.values()) {
    // Одиночный файл с той же меткой главнее: он не требует второй части.
    if (quants.has(set.id) || set.count < 2) continue;
    const parts: HfFile[] = [];
    for (let index = 1; index <= set.count; index += 1) {
      const part = set.items.get(index);
      if (!part) break;
      parts.push(part);
    }
    if (parts.length !== set.count || !parts[0]) continue;
    quants.set(set.id, {
      id: set.id,
      file: parts[0].path,
      sizeBytes: parts.reduce((sum, part) => sum + part.size, 0),
      sha256: parts[0].sha256,
      parts: parts.map((part) => ({ file: part.path, sizeBytes: part.size })),
    });
  }
  return [...quants.values()].sort((a, b) => a.sizeBytes - b.sizeBytes);
}

/** Файлы квантования по порядку: части разрезанного или единственный файл. */
export function partsOf(quant: { file: string; parts?: { file: string }[] }): string[] {
  return quant.parts?.map((part) => part.file) ?? [quant.file];
}

export function resolveUrl(repo: string, file: string): string {
  return `${HF_ORIGIN}/${repo}/resolve/main/${file}`;
}

/** Где лежит файл модели: `models/<владелец>/<репозиторий>/<файл>`. */
export function modelFilePath(paths: LocalPaths, repo: string, file: string): string {
  return join(paths.models, ...repo.split('/'), file);
}

/**
 * Скачать файлы одного квантования по порядку, с докачкой, и проверить сумму каждого.
 * Размер и сумма — из живого дерева репозитория (оно читается один раз): если файл
 * поменяли после сверки каталога, берётся новый. Любого файла нет в дереве или у него
 * нет суммы — отказ до первой записи на диск. Часть на месте и целая не качается;
 * испорченная удаляется одна, остальные остаются. Возвращает пути файлов.
 */
export async function downloadModelParts(input: {
  paths: LocalPaths;
  repo: string;
  files: string[];
  handle: JobHandle;
  fetchImpl?: FetchLike;
}): Promise<string[]> {
  const { paths, repo, files, handle } = input;
  for (const file of files)
    if (!validRepoFile(repo, file))
      throw localError('local-model-unknown', `файл ${repo}/${file} назван неверно`, {
        tag: `${repo}/${file}`,
      });
  const fetchImpl = input.fetchImpl ?? fetch;
  handle.progress({ phase: 'manifest' });
  const tree = await listRepoFiles(repo, fetchImpl);
  const listed = files.map((file) => {
    const item = tree.find((entry) => entry.path === file);
    if (!item)
      throw localError('local-asset-missing', `в репозитории ${repo} нет файла ${file}`, {
        version: repo,
        name: file,
      });
    if (!item.sha256)
      throw localError('local-checksum-missing', `для ${file} нет контрольной суммы`, {
        name: file,
      });
    return item;
  });
  const total = listed.reduce((sum, item) => sum + item.size, 0);
  handle.progress({ phase: 'pull', totalBytes: total, doneBytes: 0 });
  const dests: string[] = [];
  let offset = 0;
  for (const item of listed) {
    const dest = modelFilePath(paths, repo, item.path);
    await downloadResumable(
      resolveUrl(repo, item.path),
      dest,
      item.size,
      handle,
      { done: offset, total },
      fetchImpl,
    );
    handle.progress({ phase: 'verify', doneBytes: offset + item.size });
    await verifySha256(dest, item.sha256, item.path);
    offset += item.size;
    dests.push(dest);
  }
  return dests;
}

/** Скачать один файл модели; то же, что `downloadModelParts` для квантования из одного файла. */
export async function downloadModelFile(input: {
  paths: LocalPaths;
  repo: string;
  file: string;
  handle: JobHandle;
  fetchImpl?: FetchLike;
}): Promise<string> {
  const { file, ...rest } = input;
  const [dest] = await downloadModelParts({ ...rest, files: [file] });
  return dest ?? '';
}
