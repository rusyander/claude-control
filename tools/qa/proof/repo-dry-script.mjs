/**
 * Сухая модель задачи настоящего репозитория (P8, `--dry-dir-plan`): та же `proofDryScript` ядра, но
 * шаг плана сдаёт по единице на каталог эталона — иначе заглушка видит задачу одним куском и никогда не
 * проходит путь с несколькими единицами, по которому пойдёт единственный настоящий прогон раздельной
 * задачи. Единицы без роли: у настоящего репозитория нет среза `mechanical` (его заводит
 * `pair-dry-script.mjs` для библиотеки), роль выбирает сам суд маршрута.
 *
 * Каталог единицы — `apps/<app>/src/<dir>` (четыре первых сегмента пути); файл вне такого вида идёт
 * к своему владельцу по правилу пары (`ownerDirOf`). Единица пишет только файлы под своими путями
 * (раздел `Owned paths of this unit:` брифа шага работы); без раздела — как `proofDryScript` (весь эталон).
 *
 * Модуль грузит сервер маршрута-заглушки ядра под strip-types (`routes.stub[].script.module`).
 */
import { readFileSync } from 'node:fs';
import {
  proofDryScript,
  stepSlice,
} from '../../../apps/core/src/stub-tasks/__fixtures__/proof/dry-script.ts';
import {
  assistantTurns,
  briefValues,
  findBuiltin,
  moveAt,
  stepFor,
} from '../../../apps/core/src/stub-tasks/__fixtures__/script.ts';
import {
  checkOf,
  OWNED_ROW,
  ownerDirOf,
  REQUIREMENT,
  stepDone,
  textOf,
  under,
  workMoves,
} from './pair-dry-script.mjs';

/** `apps/<app>/src/<dir>` — каталог верхнего уровня исходников приложения (глубже файлы остаются в нём). */
const SRC_DIR = /^(apps\/[^/]+\/src\/[^/]+)\//;

/** Каталог единицы файла эталона: `apps/core/src/conductor/x/y.ts` → `apps/core/src/conductor`. */
export const dirOf = (path) => SRC_DIR.exec(path)?.[1] ?? ownerDirOf(path);

/**
 * Срез эталона по каталогам: `[{ name, dir, files }]` в порядке первого появления каталога; `name` —
 * последний сегмент пути (имя единицы плана). Одинаковые имена разных каталогов получают номер.
 */
export function dirCut(files) {
  const byDir = new Map();
  for (const f of files) {
    const dir = dirOf(f.path);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(f);
  }
  const seen = new Map();
  return [...byDir].map(([dir, own]) => {
    const base = dir.split('/').at(-1);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { name: n === 1 ? base : `${base}-${n}`, dir, files: own };
  });
}

/** Единицы плана: по одной на каталог, свои пути = каталог, проверка и требования — из брифа. */
export function dirUnits(cut, bodyJson) {
  const check = checkOf(bodyJson);
  const acRefs = [...new Set([...textOf(bodyJson).matchAll(REQUIREMENT)].map((m) => m[1]))];
  return cut.map((c) => ({
    name: c.name,
    ownedPaths: [c.dir],
    ...(check ? { check } : {}),
    acRefs,
  }));
}

/** Файлы шага работы: под путями своей единицы (раздел владения брифа); раздела нет — `null` (весь эталон). */
export function dirWorkFiles(cut, bodyJson) {
  const owned = OWNED_ROW.exec(textOf(bodyJson))?.[1];
  if (owned === undefined) return null;
  const paths = owned.split(', ').filter(Boolean);
  return cut.flatMap((c) => c.files).filter((f) => under(f.path, paths));
}

/** Сценарий для `routes.stub[].script`: `{ module: <этот файл>, export: 'repoDryScript', args: [{ refFile }] }`. */
export function repoDryScript(input) {
  const inner = proofDryScript(input);
  let ref;
  let cut;
  return async (ctx) => {
    const body = ctx.request.body ?? {};
    const step = stepSlice(body);
    // Боковые запросы CLI (без оболочки и без брифа шага) — как у `proofDryScript`.
    const tools = ctx.info.tools;
    const main =
      findBuiltin(tools, 'shell') !== undefined ||
      (findBuiltin(tools, 'read') !== undefined && findBuiltin(tools, 'write') === undefined);
    if (!main || !['plan', 'work'].includes(step.kind) || !briefValues(body).stepId)
      return inner(ctx);
    ref ??= JSON.parse(readFileSync(input.refFile, 'utf8'));
    cut ??= dirCut(ref.files);
    const text = JSON.stringify(body);
    let moves;
    if (step.kind === 'plan') {
      moves = [
        stepDone({
          summary: 'plan: one unit per directory',
          units: dirUnits(cut, text),
        }),
      ];
    } else {
      const files = dirWorkFiles(cut, text);
      if (files === null) return inner(ctx);
      moves = workMoves(files, ref.title);
    }
    const move = moveAt(moves, assistantTurns(ctx.dialect, step.body));
    if (!move || move === 'turn-end') return { text: 'Step finished.' };
    return stepFor(move, ctx);
  };
}
