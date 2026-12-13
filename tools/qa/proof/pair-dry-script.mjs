/**
 * Сухая модель пары (F1): та же `proofDryScript` ядра, но шаги плана и работы идут по срезу
 * `dryCut` — иначе сухой прогон всегда идёт одним куском `implement` (план без кусков), и суду
 * маршрута нечего понижать.
 *
 * Срез самосогласован: каждый кусок пишет только свои файлы, и дерево каждого куска само по себе
 * зелёное. Правка эталона (переименование через пакеты) — целиком в первом куске (у него весь
 * эталон и тест к нему); остальное — независимые помощники: модуль и его тест в ОДНОМ TS-пакете
 * эталона, пакеты по кругу (у ts-l-01 — api, cli, core-lib; у ts-l-02 — cli, web; у ts-m-01 один
 * api — все помощники в нём, но файлы у каждого куска свои). Старого имени в помощниках нет.
 * Делить переименование по папкам нельзя: core-lib переименован, api ещё зовёт старое имя —
 * красное дерево у куска, а правка чужих файлов — «changed code outside own units» на суде части.
 * Эталон без TS-пакета срез не делит (`cutRefusal`): прогон отказывает до стенда.
 *
 * Уровни: план родителя сдаёт три куска (три дочерние задачи XL); план дочерней задачи
 * (заголовок раздела task `… · piece-N` или запрос `Part "piece-N" of the task …`) — подкуски своего куска, не меньше двух (единица соло не несёт
 * роли `mechanical`, и суду маршрута снова нечего понижать). Работа пишет файлы среза под своими
 * путями (`Owned paths of this unit: …`), без них — файлы своей части; ни того ни другого — как
 * `proofDryScript` (весь эталон). Ревью и прочие шаги — без изменений.
 *
 * Модуль грузит сервер маршрута-заглушки ядра под strip-types (`routes.stub[].script.module`).
 */
import {
  dryTest,
  proofDryScript,
  stepSlice,
  withFusionVerdict,
} from '../../../apps/core/src/stub-tasks/__fixtures__/proof/dry-script.ts';
import {
  assistantTurns,
  briefValues,
  findBuiltin,
  moveAt,
  stepFor,
} from '../../../apps/core/src/stub-tasks/__fixtures__/script.ts';
import { readFileSync } from 'node:fs';

export const REQUIREMENT =
  /R\d+ id ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g;
/** Строка реестра проверок в брифе плана: `- <id> = <команда>` (строка текста, не JSON). */
const CHECK_ROW = /^- (\S+) = (.*)$/;
/** Раздел владения в брифе шага единицы деления (`policy/ownership` ядра): строка до точки в конце. */
export const OWNED_ROW = /^Owned paths of this unit: (.*)\.$/m;
/**
 * Часть дочерней задачи XL (`conductor/split/children.ts`): первая строка её запроса
 * (`Part "piece-N" of the task`) или заголовок в разделе task брифа (`<заголовок> · piece-N`). Бриф
 * шага несёт только заголовок — по одной строке запроса дочерний план брал весь срез родителя.
 */
const PART_ROW = /Part "(piece-\d+)" of the task|^## task\n.* · (piece-\d+)$/m;
const partOf = (text) => {
  const m = PART_ROW.exec(text);
  return m ? (m[1] ?? m[2]) : undefined;
};

/**
 * Текст тела запроса: все строковые значения JSON через перевод строки, экранирование снято. Разбор
 * по сырому JSON спотыкался о `\"` (строка реестра с кавычкой до `{units}` читалась как готовая
 * проверка). Не JSON — как есть.
 */
export function textOf(bodyJson) {
  let body;
  try {
    body = JSON.parse(bodyJson);
  } catch {
    return bodyJson;
  }
  const out = [];
  const walk = (v) => {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(body);
  return out.join('\n');
}
const PIECES = 3;
const HELPERS_PER_PIECE = 2;

/** Каталог-владелец файла: `packages/<имя>` / `services/<имя>` / `apps/<имя>` / `tools/<имя>`, иначе первый. */
export function ownerDirOf(path) {
  const parts = path.split('/');
  if (parts.length > 2 && ['packages', 'services', 'apps', 'tools'].includes(parts[0]))
    return `${parts[0]}/${parts[1]}`;
  return parts.length > 1 ? parts[0] : path;
}

/** Проверка куска — первая из реестра брифа без подстановки (`{units}`); нет реестра — null. */
export function checkOf(bodyJson) {
  const text = textOf(bodyJson);
  const at = text.indexOf('Checks of ');
  if (at < 0) return null;
  for (const line of text.slice(at).split('\n')) {
    const m = CHECK_ROW.exec(line);
    if (m && !m[2].includes('{')) return m[1];
  }
  return null;
}

/** TS-пакеты эталона (`<пакет>/src/…ts`) — по порядку появления. */
function tsPackages(files) {
  return [
    ...new Set(files.filter((f) => /\/src\/.+\.ts$/.test(f.path)).map((f) => ownerDirOf(f.path))),
  ];
}

/** Помощник подкуска: модуль с именованным экспортом и его тест рядом в `<пакет>/test/`. */
function helperFiles(pkg, tag) {
  const fn = `proofDryPiece${tag.replace(/\D/g, '')}`;
  const base = `proof-dry-piece-${tag}`;
  return [
    {
      path: `${pkg}/src/${base}.ts`,
      text: `/** Proof dry helper of ${tag}: an edit local to this package. */\nexport function ${fn}(): string {\n  return '${tag}';\n}\n`,
      existed: false,
    },
    {
      path: `${pkg}/test/${base}.test.ts`,
      text: `import { describe, expect, it } from 'vitest';\nimport { ${fn} } from '../src/${base}.ts';\n\ndescribe('${base}', () => {\n  it('names its piece', () => {\n    expect(${fn}()).toBe('${tag}');\n  });\n});\n`,
      existed: false,
    },
  ];
}

/**
 * Срез эталона на куски: `[{ name, subs: [{ name, files }] }]`, файл — `{ path, text, existed }`.
 * Кусок 1 — переименование (весь эталон + тест `dryTest` ядра) и помощник; куски 2..3 — по два
 * помощника; кусок N — в N-м TS-пакете эталона по кругу. Файлы всех подкусков попарно разные. Нет
 * TS-пакета — один кусок с одним подкуском (весь эталон): соло, `cutRefusal` его называет.
 */
export function dryCut(files) {
  const test = dryTest(files);
  const rename = [...files, ...(test ? [{ ...test, existed: false }] : [])];
  const pkgs = tsPackages(files);
  if (pkgs.length === 0) return [{ name: 'piece-1', subs: [{ name: 'piece-1-1', files: rename }] }];
  return Array.from({ length: PIECES }, (_, i) => {
    const name = `piece-${i + 1}`;
    const pkg = pkgs[i % pkgs.length];
    const helpers = Array.from({ length: HELPERS_PER_PIECE }, (_, j) => ({
      name: `${name}-${j + 1}`,
      files: helperFiles(pkg, `${i + 1}-${j + 1}`),
    }));
    return { name, subs: i === 0 ? [{ name: `${name}-1`, files: rename }, helpers[1]] : helpers };
  });
}

/** Почему срез не служит задаче (соло — ни одной строки механики у пары); служит — null. */
export function cutRefusal(files) {
  if (dryCut(files).length >= 2) return null;
  return 'в эталоне нет TS-пакета (<пакет>/src/*.ts) — срез не делит задачу на куски mechanical';
}

/** Пути файлов куска (все подкуски). */
export const pathsOfPiece = (piece) => piece.subs.flatMap((s) => s.files.map((f) => f.path));

/** Кусок плана: роль `mechanical`, свои пути = ровно его файлы, полная спецификация, все требования. */
function unitOf(name, paths, check, acRefs) {
  return {
    name,
    ownedPaths: paths,
    role: 'mechanical',
    ...(check ? { check } : {}),
    acRefs,
    spec: {
      files: paths,
      interface: 'the same exports and formats, only the renamed names change',
      ...(check ? { check } : {}),
    },
  };
}

/**
 * Куски плана по срезу: план родителя — куски среза; план дочерней задачи (`Part "piece-N"`) —
 * подкуски её куска. Проверка — из реестра брифа, требования — все из брифа.
 */
export function cutUnits(cut, bodyJson) {
  const check = checkOf(bodyJson);
  const text = textOf(bodyJson);
  const acRefs = [...new Set([...text.matchAll(REQUIREMENT)].map((m) => m[1]))];
  const part = partOf(text);
  const piece = part ? cut.find((p) => p.name === part) : undefined;
  if (piece)
    return piece.subs.map((s) =>
      unitOf(
        s.name,
        s.files.map((f) => f.path),
        check,
        acRefs,
      ),
    );
  return cut.map((p) => unitOf(p.name, pathsOfPiece(p), check, acRefs));
}

export const under = (path, owned) => owned.some((o) => path === o || path.startsWith(`${o}/`));

/**
 * Файлы, которые пишет шаг работы: под своими путями единицы (раздел владения), иначе — файлы
 * своей части (`Part "piece-N"`), иначе `null` (весь эталон, как `proofDryScript`).
 */
export function workFilesOf(cut, bodyJson) {
  const all = cut.flatMap((p) => p.subs.flatMap((s) => s.files));
  const text = textOf(bodyJson);
  const owned = OWNED_ROW.exec(text)?.[1];
  if (owned !== undefined) {
    const paths = owned.split(', ').filter(Boolean);
    return all.filter((f) => under(f.path, paths));
  }
  const part = partOf(text);
  const piece = part ? cut.find((p) => p.name === part) : undefined;
  return piece ? piece.subs.flatMap((s) => s.files) : null;
}

export const stepDone = (args) => ({
  op: 'model-tool',
  tool: 'step_done',
  args: { stepId: '${stepId}', outcome: 'done', requirements: [], ...args },
});

/** Ходы работы по своим файлам: прочесть бывший (Write CLI), записать или удалить, закоммитить. */
export function workMoves(files, title) {
  const moves = [];
  for (const f of files) {
    if (f.text === null) {
      moves.push({ op: 'shell', argv: ['git', 'rm', '-q', '--', f.path] });
      continue;
    }
    if (f.existed) moves.push({ op: 'read', path: `\${copy}/${f.path}` });
    moves.push({ op: 'write', path: `\${copy}/${f.path}`, content: f.text });
  }
  if (files.length > 0) {
    moves.push({ op: 'shell', argv: ['git', 'add', '-A'] });
    moves.push({ op: 'shell', argv: ['git', 'commit', '-q', '-m', title] });
  }
  moves.push(stepDone({ summary: `${files.length} file(s) of this unit changed and committed` }));
  return moves;
}

/** Сценарий для `routes.stub[].script`: `{ module: <этот файл>, export: 'pairDryScript', args: [{ refFile }] }`. */
export function pairDryScript(input) {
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
    cut ??= dryCut(ref.files);
    const text = JSON.stringify(body);
    let moves;
    if (step.kind === 'plan') {
      // Бриф судьи слияния несёт сданных кандидатов: план без вердикта суд шага отклоняет
      // (`fusion-verdict-missing`), поэтому вердикт добавляет та же функция, что у сухой модели ядра.
      moves = withFusionVerdict(
        [
          stepDone({
            summary: 'plan: self-consistent mechanical pieces, each writes only its own files',
            units: cutUnits(cut, text),
          }),
        ],
        step.kind,
        JSON.stringify(step.body),
      );
    } else {
      const files = workFilesOf(cut, text);
      if (files === null) return inner(ctx);
      moves = workMoves(files, ref.title);
    }
    const move = moveAt(moves, assistantTurns(ctx.dialect, step.body));
    if (!move || move === 'turn-end') return { text: 'Step finished.' };
    return stepFor(move, ctx);
  };
}
