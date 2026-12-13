import { parseYaml } from '../yaml-lite.ts';
import {
  extOf,
  fileCoveredBy,
  minusBase,
  outcomeOf,
  riskOfFiles,
  stripJsonc,
  withoutBom,
} from './common.ts';
import type { KindCheckClass, KindFinding } from './kinds.types.ts';

/**
 * Класс `config` (этап 18, WP6, P227): тронутые файлы настройки. Правила: файл разбирается
 * (`parse`: JSON, JSONC у tsconfig/jsconfig/.vscode/`*.jsonc`, блочный YAML), известная форма держит
 * схему (`schema`: `package.json` — строки имени и версии, карты строк скриптов и зависимостей,
 * `type`; `tsconfig*.json` — `compilerOptions` объект, `extends` строка или список, `include` /
 * `exclude` / `files` списки строк, `references` — объекты с `path`). Путь CI и выкладки — ступень
 * R3 итога (опись путей риска ядра), не находка: такой кусок ведёт потолок. TOML, INI и YAML с
 * якорями, тегами или несколькими документами — вне досягаемости: `unknown` по файлу, не находка.
 * Есть основа правки (`input.base`) — судится правка: ошибка, что была в основе, шаг не красит.
 */

export const CONFIG_GLOBS = [
  '**/*.json',
  '**/*.jsonc',
  '**/*.yaml',
  '**/*.yml',
  '**/*.toml',
  '**/*.ini',
  '.github/**',
];
/**
 * Файлы, которые инструмент читает как JSONC (комментарии, висячие запятые): tsconfig, `.vscode`,
 * `*.jsonc` и настройки линтеров и сборки (`.oxlintrc.json`, `biome.json`, `turbo.json`…). Остальной
 * `.json` — `package.json` и каталоги — строгий: npm и Node комментарий не прочтут.
 */
const JSONC = new RegExp(
  [
    String.raw`(^|\/)(tsconfig|jsconfig)[^/]*\.json$`,
    String.raw`\.jsonc$`,
    String.raw`(^|\/)\.vscode\/`,
    String.raw`(^|\/)\.devcontainer(\/|\.json$)`,
    String.raw`(^|\/)\.?(cspell|markdownlint|tslint)\.json$`,
    String.raw`(^|\/)\.(eslintrc|oxlintrc|swcrc|babelrc|oxfmtrc)\.json$`,
    String.raw`(^|\/)(biome|turbo|deno|api-extractor|renovate)\.json$`,
  ].join('|'),
);
/** Якорь, ссылка или тег YAML: разбор не наш. */
const YAML_ANCHOR_OR_TAG = /(^|[\s:[,-])[&*!][\w-]/m;
/**
 * Отказ упрощённого разбора, который и в полном YAML — ошибка (отступ табуляцией запрещён самим
 * YAML). Остальные отказы `yaml-lite` могут быть его пределом (многострочный простой скаляр), а не
 * поломкой файла: такой файл не судится, ложного красного нет.
 */
const YAML_DEFINITE = /tab indent/;

/** Второй документ: `---` или `...` после первой содержательной строки. */
function multiDocument(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trimEnd());
  const first = lines.findIndex((l) => /\S/.test(l) && !l.trimStart().startsWith('#'));
  return lines.some((l, i) => i > first && /^(---|\.\.\.)$/.test(l));
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isStrMap = (v: unknown): boolean =>
  isObj(v) && Object.values(v).every((x) => typeof x === 'string');
const isStrList = (v: unknown): boolean =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

function packageProblems(doc: unknown): string[] {
  if (!isObj(doc)) return ['package.json is not an object'];
  const out: string[] = [];
  for (const k of ['name', 'version', 'main', 'module', 'types'])
    if (k in doc && typeof doc[k] !== 'string') out.push(`${k} is not a string`);
  for (const k of [
    'scripts',
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ])
    if (k in doc && !isStrMap(doc[k])) out.push(`${k} is not a map of strings`);
  if ('type' in doc && doc.type !== 'module' && doc.type !== 'commonjs')
    out.push(`type is ${JSON.stringify(doc.type)}, not module or commonjs`);
  return out;
}

function tsconfigProblems(doc: unknown): string[] {
  if (!isObj(doc)) return ['tsconfig is not an object'];
  const out: string[] = [];
  if ('compilerOptions' in doc && !isObj(doc.compilerOptions))
    out.push('compilerOptions is not an object');
  if ('extends' in doc && typeof doc.extends !== 'string' && !isStrList(doc.extends))
    out.push('extends is not a string or a list of strings');
  for (const k of ['include', 'exclude', 'files'])
    if (k in doc && !isStrList(doc[k])) out.push(`${k} is not a list of strings`);
  if (
    'references' in doc &&
    !(
      Array.isArray(doc.references) &&
      doc.references.every((r) => isObj(r) && typeof r.path === 'string')
    )
  )
    out.push('references is not a list of {path}');
  return out;
}

function schemaOf(path: string): ((doc: unknown) => string[]) | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (name === 'package.json') return packageProblems;
  if (/^tsconfig[^/]*\.json$/.test(name)) return tsconfigProblems;
  return null;
}

/** Находки одного файла и признак «судили»; не по силам разбору — причина, не находка. */
function inspect(
  path: string,
  text: string,
): { judged: boolean; findings: KindFinding[]; reason: string | null } {
  const ext = extOf(path);
  let doc: unknown;
  try {
    if (ext === 'json' || ext === 'jsonc')
      doc = JSON.parse(JSONC.test(path) ? stripJsonc(text) : text) as unknown;
    else if (ext === 'yaml' || ext === 'yml') {
      if (YAML_ANCHOR_OR_TAG.test(text) || multiDocument(text))
        return {
          judged: false,
          findings: [],
          reason: `${path}: YAML with anchors, tags or several documents is out of reach`,
        };
      try {
        doc = parseYaml(text);
      } catch (error) {
        const why = (error as Error).message;
        if (YAML_DEFINITE.test(why)) throw error;
        return {
          judged: false,
          findings: [],
          reason: `${path}: the block YAML reader cannot read it (${why}), not judged`,
        };
      }
    } else
      return {
        judged: false,
        findings: [],
        reason: `${path}: ${ext || 'this'} format is out of reach`,
      };
  } catch (error) {
    return {
      judged: true,
      findings: [{ rule: 'parse', file: path, detail: (error as Error).message.slice(0, 200) }],
      reason: null,
    };
  }
  return {
    judged: true,
    findings: (schemaOf(path)?.(doc) ?? []).map((problem) => ({
      rule: 'schema',
      file: path,
      detail: problem,
    })),
    reason: null,
  };
}

export const configCheck: KindCheckClass = {
  id: 'config',
  kind: 'config',
  globs: CONFIG_GLOBS,
  run(raw) {
    const input = withoutBom(raw);
    const findings: KindFinding[] = [];
    const reasons: string[] = [];
    const judged: string[] = [];
    const covered = input.changed.filter((p) => fileCoveredBy(p, CONFIG_GLOBS));
    for (const path of covered) {
      const text = input.read(path);
      if (text === null) {
        reasons.push(`${path}: deleted or unreadable, not judged`);
        continue;
      }
      const got = inspect(path, text);
      if (got.reason !== null) {
        reasons.push(got.reason);
        continue;
      }
      judged.push(path);
      // Правка судится по тому, что она внесла: давняя ошибка схемы основы шаг не красит (F-120).
      const baseText = input.base ? input.base.read(path) : null;
      const old = baseText === null ? [] : inspect(path, baseText).findings;
      findings.push(...minusBase(got.findings, old));
    }
    const risk = riskOfFiles(input, covered, reasons);
    return outcomeOf('config', judged, findings, reasons, risk);
  },
};
