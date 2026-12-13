import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RepoFixture } from '../../stub-tasks.types.ts';

/**
 * Синтетические репозитории этапа 13 (план P1): `synthetic` — pnpm-воркспейс на ~100 файлов
 * (TS-пакеты + Vite, Go-сервис, Python-инструмент, CI), `backend` — Go-сервис с миграциями,
 * контрактом и compose-файлом postgres. Исходники лежат ДАННЫМИ (`*.tmpl`), не живыми `.ts`:
 * vitest собирает `src/**\/*.test.ts`, tsconfig ядра включает `src` — живой шаблон стал бы чужим
 * тестом и чужим кодом ядра (F2, R11).
 *
 * Имя шаблона = путь в репозитории + `.tmpl`; сегмент `dot_x` = `.x`: файлы-точки агентдека
 * (`.gitignore`, `.env.*`) иначе спрятались бы самим агентдеком или сработали бы на нём.
 *
 * Два выхода одного источника: форма `TaskInput['repo']` для `makeStand` и настоящий git-репозиторий
 * с закреплённым автором, датой и `core.autocrlf=false` — его sha заморожен в `manifest.json`
 * (дрейф генератора или шаблона ⇒ красный `repos.test.ts`).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SUFFIX = '.tmpl';
const DOT = 'dot_';

export type ProofRepoId = 'synthetic' | 'backend';
export const PROOF_REPOS: readonly ProofRepoId[] = ['synthetic', 'backend'];

/** Якорь задачи библиотеки P2: строка `TODO(proof:<id>)` ровно один раз во всём репозитории. */
export interface ProofAnchor {
  id: string;
  file: string;
  hint: string;
}

export interface ProofRepoManifest {
  baseBranch: string;
  baseSha: string;
  message: string;
  /** Границы числа файлов: шаблон, разросшийся или усохший молча, — тоже дрейф. */
  files: { min: number; max: number };
  anchors: ProofAnchor[];
}

export interface ProofManifest {
  v: 1;
  identity: { name: string; email: string; date: string };
  repos: Record<ProofRepoId, ProofRepoManifest>;
}

export function readProofManifest(): ProofManifest {
  return JSON.parse(readFileSync(join(HERE, 'manifest.json'), 'utf8')) as ProofManifest;
}

function targetPath(rel: string): string {
  return rel
    .slice(0, -SUFFIX.length)
    .split('/')
    .map((seg) => (seg.startsWith(DOT) ? `.${seg.slice(DOT.length)}` : seg))
    .join('/');
}

function walk(root: string, rel: string, out: Record<string, string>): void {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      walk(root, child, out);
      continue;
    }
    // Чужой файл в каталоге шаблонов (без `.tmpl`) — не молча мимо: его бы не было в репозитории.
    if (!entry.name.endsWith(SUFFIX)) throw new Error(`proof template without ${SUFFIX}: ${child}`);
    const text = readFileSync(join(root, child), 'utf8');
    // CR в шаблоне сдвинул бы sha между Windows и Linux — генератор отказывает, а не чинит.
    if (text.includes('\r')) throw new Error(`proof template has CR: ${child}`);
    out[targetPath(child)] = text;
  }
}

/** Форма `TaskInput['repo']`: файлы первого коммита по пути, отсортированные. */
export function proofRepo(id: ProofRepoId): RepoFixture {
  const raw: Record<string, string> = {};
  walk(join(HERE, id), '', raw);
  const files: Record<string, string> = {};
  for (const path of Object.keys(raw).sort()) files[path] = raw[path] as string;
  return { baseBranch: readProofManifest().repos[id].baseBranch, files };
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

/**
 * Настоящий репозиторий в `dir` (каталог создаётся; пустой или новый): один коммит базы.
 * Системный конфиг git выключен (`GIT_CONFIG_NOSYSTEM`: у Git for Windows там `autocrlf=true`),
 * локальный `core.autocrlf=false` стоит до `add`, хуки не зовутся (`--no-verify`), подпись выключена.
 */
export function materialiseProofRepo(id: ProofRepoId, dir: string): { dir: string; sha: string } {
  const manifest = readProofManifest();
  const repo = manifest.repos[id];
  const fixture = proofRepo(id);
  mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: manifest.identity.name,
    GIT_AUTHOR_EMAIL: manifest.identity.email,
    GIT_AUTHOR_DATE: manifest.identity.date,
    GIT_COMMITTER_NAME: manifest.identity.name,
    GIT_COMMITTER_EMAIL: manifest.identity.email,
    GIT_COMMITTER_DATE: manifest.identity.date,
  };
  git(dir, ['init', '--quiet', '-b', repo.baseBranch], env);
  git(dir, ['config', 'core.autocrlf', 'false'], env);
  git(dir, ['config', 'core.safecrlf', 'false'], env);
  git(dir, ['config', 'commit.gpgsign', 'false'], env);
  git(dir, ['config', 'user.name', manifest.identity.name], env);
  git(dir, ['config', 'user.email', manifest.identity.email], env);
  for (const [path, text] of Object.entries(fixture.files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, ['add', '-A'], env);
  git(dir, ['commit', '--quiet', '--no-verify', '-m', repo.message], env);
  return { dir, sha: git(dir, ['rev-parse', 'HEAD'], env) };
}
