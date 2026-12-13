/**
 * Сторож цитат: внутренние имена и адреса ЧУЖОГО закрытого репозитория не
 * попадают в публичный репозиторий панели — ни в содержимое файлов, ни в их
 * имена.
 *
 *   node tools/qa/check-citations.mjs             — проверка, exit 1 на находке
 *   node tools/qa/check-citations.mjs --selftest  — сторож обязан краснеть на подброшенной строке
 *
 * Статический прогон: ни стенда, ни сети. Читает ВСЕ файлы, которые знает git
 * (отслеживаемые и новые неигнорируемые), кроме `.agent/` и `node_modules`.
 *
 * ЧТО СЧИТАЕТСЯ ЦИТАТОЙ. Инженерный факт о платформе компании публиковать
 * можно: «на стороне платформы схема запроса отбрасывает поле `tools`»,
 * «потолок не-потокового ответа — 120 с». Нельзя публиковать АДРЕС этого
 * факта: имя их модуля или сервиса, путь к файлу их репозитория, номер строки,
 * ревизию, идентификатор их трекера, имя их стенда. Правило простое: факт
 * остаётся, адрес уходит.
 *
 * Разрешённых мест нет — намеренно: цитата, «временно» оставленная в одном
 * файле, расползается копированием, а публичный репозиторий помнит всё.
 * Поэтому сам сторож запрещённых слов тоже не несёт: каждое СОБИРАЕТСЯ из
 * кусков (`alt`), и ни один литерал в этом файле не равен запрещённому слову.
 * Список при этом остаётся ДАННЫМИ — дописать строку в `FORBIDDEN` можно, не
 * трогая код.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');

/** Слово из кусков: литерала запрещённого слова в этом файле не появляется. */
const w = (...parts) => parts.join('');

/** Чередование `(a|b|c)` из слов, каждое из которых собрано из кусков. */
const alt = (...words) => `(${words.map((parts) => w(...parts)).join('|')})`;

/** Имена модулей чужой платформы (после `mod-`), каждое из кусков. */
const MODULES = [
  ['llm', 'box'],
  ['guardrails', 'box'],
  ['kb', 'box'],
  ['agent', 'box'],
  ['tool', 'registry'],
  ['mcp', 'box'],
  ['image', 'box'],
  ['asr', 'box'],
  ['tts', 'box'],
  ['eval', 'box'],
  ['ner', 'box'],
  ['parse', 'box'],
  ['sentiment', 'box'],
];

/** Модули, чьё имя запрещено и без префикса `mod-`. */
const BARE_MODULES = MODULES.slice(0, 4);

/** Имена сервисов чужой установки (после `inst-`). */
const SERVICES = [
  ['api'],
  ['admin', '-api'],
  ['admin', '-ui'],
  ['chat', '-ui'],
  ['gateway'],
  ['telemetry'],
];

/**
 * Каталог их репозитория в пути: сегмент с именем их модуля или сервиса. Имя
 * файла или `файл:строка` — АДРЕС только вместе с таким каталогом перед ним
 * (`<каталог>/…/файл.go:12`); голый `a.go:1` или `router.go.tmpl` — обычный
 * синтетический пример разбора вывода тестов, адреса чужого репозитория в нём нет.
 */
const THEIR_DIR =
  '\\b(?:mod-' +
  alt(...MODULES) +
  '|' +
  alt(...BARE_MODULES) +
  '|' +
  w('inst', '-') +
  alt(...SERVICES) +
  ')(?:/[\\w.-]+)*/';

/**
 * Список запрещённого — ДАННЫЕ. Каждая строка: `why` (что именно палится) и
 * `re` (регистронезависимое выражение). Дописывать сюда строки безопасно: код
 * ниже о содержимом списка ничего не знает.
 */
export const FORBIDDEN = [
  {
    why: 'имя модуля чужой платформы',
    re: new RegExp('\\bmod-' + alt(...MODULES) + '\\b', 'iu'),
  },
  {
    why: 'имя модуля чужой платформы без префикса',
    re: new RegExp('\\b' + alt(...BARE_MODULES) + '\\b', 'iu'),
  },
  {
    why: 'имя сервиса чужой установки',
    re: new RegExp('\\b' + w('inst', '-') + alt(...SERVICES) + '\\b', 'iu'),
  },
  {
    why: 'имя их чарта или сервиса учёта',
    re: new RegExp(alt(['instance', '-platform'], ['saas', '-usage-tracker']), 'iu'),
  },
  {
    why: 'путь к их рабочей копии',
    re: new RegExp(w('company', '-') + alt(['platform'], ['deployment']), 'iu'),
  },
  {
    why: 'файл их репозитория со строкой',
    re: new RegExp(THEIR_DIR + '[\\w.-]+\\.(py|go):\\d', 'iu'),
  },
  {
    why: 'имя файла их репозитория в их каталоге',
    re: new RegExp(
      THEIR_DIR +
        alt(
          ['rou', 'ter'],
          ['sche', 'mas'],
          ['hel', 'pers'],
          ['stre', 'aming'],
          ['anony', 'mization'],
          ['pri', 'cer'],
          ['bud', 'get'],
          ['api', 'key'],
        ) +
        '\\.(py|go)\\b',
      'iu',
    ),
  },
  {
    // Составные имена их файлов не бывают у чужого кода случайно — им каталог не нужен.
    why: 'имя файла их репозитория',
    re: new RegExp(
      '\\b' +
        alt(
          ['respon', 'ses_api'],
          ['llm', '_router'],
          ['handler', '_public_api'],
          ['handler', '_agent_api'],
          ['key', '_service'],
          ['model', '_catalog'],
        ) +
        '\\.(py|go)\\b',
      'iu',
    ),
  },
  {
    why: 'ревизия их репозитория',
    re: new RegExp('\\b' + alt(['eb18684', 'f5'], ['0cde902', '36']) + '\\b', 'iu'),
  },
  {
    why: 'идентификатор их трекера',
    re: new RegExp('\\b' + w('VA', 'B') + '-\\d', 'iu'),
  },
  {
    why: 'префикс проекта их трекера',
    re: new RegExp('\\b' + w('GO', 'R') + '-\\d', 'iu'),
  },
  {
    why: 'имя их стенда',
    re: new RegExp('\\b' + w('inst', '\\.dev'), 'iu'),
  },
  {
    why: 'ссылка на строку их исходников',
    re: new RegExp(w('Где у ', 'вас'), 'iu'),
  },
  {
    why: 'ссылка на чтение их исходников',
    re: new RegExp(w('по исходни', 'кам') + '[^.\\n]{0,40}(платформ|контур|llm)', 'iu'),
  },
];

const SKIP = [/^\.agent\//, /(^|\/)node_modules\//];

/** Все пути git (отслеживаемые и новые неигнорируемые), кириллица без экранирования. */
function listPaths() {
  const git = (args) =>
    execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
      .split('\n')
      .filter(Boolean);
  return [
    ...new Set([...git(['ls-files']), ...git(['ls-files', '--others', '--exclude-standard'])]),
  ].filter((file) => !SKIP.some((re) => re.test(file)) && existsSync(join(ROOT, file)));
}

/** Имя файла с чужим именем — находка при любом содержимом. */
export function auditPaths(paths) {
  return paths.flatMap((path) =>
    FORBIDDEN.filter((entry) => entry.re.test(path)).map(
      (entry) => `${path}: ${entry.why} в имени файла — переименуйте файл`,
    ),
  );
}

/** Вхождения по строкам: [{ line, text, match, why }]. */
export function findCitations(source) {
  const hits = [];
  source.split('\n').forEach((line, index) => {
    for (const entry of FORBIDDEN) {
      const match = entry.re.exec(line);
      if (!match) continue;
      hits.push({
        line: index + 1,
        text: line.trim().slice(0, 160),
        match: match[0],
        why: entry.why,
      });
    }
  });
  return hits;
}

/** Нарушения по набору файлов { путь: текст }. */
export function audit(files) {
  const problems = [];
  for (const [file, source] of Object.entries(files)) {
    for (const hit of findCitations(source)) {
      problems.push(`${file}:${hit.line}: ${hit.why} «${hit.match}» — ${hit.text}`);
    }
  }
  return problems;
}

function selftest() {
  let failed = 0;
  const expect = (ok, label) => {
    console.log(`${ok ? '✓' : '✕'} ${label}`);
    if (!ok) failed += 1;
  };
  // Подброшенные слова собираются здесь же: буквально их в дереве нет.
  const mod = w('mod-', 'llm', 'box');
  const svc = w('inst', '-', 'api');
  const py = w('rou', 'ter', '.py');
  const go = w('pri', 'cer', '.go');
  const dirSvc = w('inst', '-', 'api', '/app/'); // их каталог: сервис
  const dirMod = w('mod-', 'llm', 'box', '/internal/store/'); // их каталог: модуль
  const stand = w('inst', '.dev');
  /** Какие правила сработали на строке: отличает «сработало ИМЕННО это правило» от «покраснело чем-то». */
  const whys = (text) => findCitations(text).map((hit) => hit.why);
  const lineWhy = 'файл их репозитория со строкой';
  const nameWhy = 'имя файла их репозитория в их каталоге';
  const rev = w('eb18684', 'f5');
  const chart = w('instance', '-platform', '-yc');

  expect(
    audit({ 'docs/x.ru.md': `схема ${mod} отбрасывает \`tools\`\n` }).length >= 1,
    'имя чужого модуля — находка',
  );
  expect(
    audit({ 'tools/qa/x.mjs': `// потолок стоит в ${svc}\n` }).length === 1,
    'имя чужого сервиса — находка',
  );
  expect(
    whys(`(\`${dirSvc}${py}:243\`)`).includes(lineWhy) &&
      whys(`(\`${dirSvc}${py}:243\`)`).includes(nameWhy),
    'их каталог + файл со строкой — находка дважды: и путь со строкой, и имя файла',
  );
  expect(
    whys(`см. ${dirMod}usage.go:1`).includes(lineWhy),
    'путь через каталог их модуля, файл с любым именем, со строкой — находка',
  );
  expect(
    audit({ 'packages/contracts/src/x.ts': ` * тарифицирует ${dirMod}${go}\n` }).some((p) =>
      p.includes(nameWhy),
    ),
    'имя их go-файла в их каталоге без строки — тоже находка',
  );
  expect(audit({ 'docs/x.md': `стенд ${stand}\n` }).length === 1, 'имя их стенда — находка');
  expect(
    auditPaths([`docs/${dirSvc}${py}`]).length >= 1,
    'их каталог + имя файла в имени файла — находка',
  );
  expect(
    audit({ 'a.ts': ` * разбор ${w('llm', '_router', '.py')}\n` }).length === 1,
    'составное имя их файла находка и без каталога',
  );
  expect(audit({ 'TASKS-X.md': `на ревизии \`${rev}\`\n` }).length === 1, 'ревизия — находка');
  expect(
    audit({ 'TASKS-X.md': `тарифицирует (${w('VA', 'B-', '94')})\n` }).length === 1,
    'идентификатор их трекера — находка',
  );
  expect(
    audit({ 'tools/mcp/x.mjs': `например ${w('GO', 'R-', '1234')}\n` }).length === 1,
    'префикс проекта их трекера — находка',
  );
  expect(
    audit({ 'docs/x.md': `${w('Где у ', 'вас')}: путь и строка\n` }).length === 1,
    'формула ссылки на их исходники — находка',
  );
  expect(
    audit({ 'TASKS-X.md': `проверено ${w('по исходни', 'кам')} платформы компании\n` }).length ===
      1,
    'ссылка на чтение их исходников — находка',
  );
  expect(
    audit({ 'TASKS-X.md': `чарт ${chart} переопределяет\n` }).length === 1,
    'имя их чарта — находка',
  );
  expect(
    auditPaths([`docs/${mod}.md`]).length >= 1 && auditPaths(['docs/PLATFORM.ru.md']).length === 0,
    'чужое имя в имени файла — находка, своё имя — нет',
  );
  // Ложные срабатывания, которые сторож обязан НЕ делать.
  // Синтетические файлы разбора вывода go/python-тестов — адреса чужого репозитория в них нет.
  const synthetic = [
    'svc/a.go:1',
    'handler_test.go:4',
    'orders_test.go:12',
    'helpers.py:3',
    'pkg/a.py:1',
    'svc/b/z.go:5',
    '--- FAIL: TestX (0.00s)\n    store.go:4: boom',
    '  ' + w('rou', 'ter', '.py') + ':9',
    w('hel', 'pers', '.py') + ':3',
  ];
  for (const text of synthetic) {
    expect(
      audit({ 'apps/x/y.test.ts': `${text}\n` }).length === 0,
      `синтетика без их каталога — не находка: ${text.split('\n').pop().trim()}`,
    );
  }
  expect(
    auditPaths([
      'apps/core/src/stub-tasks/__fixtures__/proof/repos/backend/internal/httpapi/' +
        w('rou', 'ter', '.go.tmpl'),
      'apps/x/' + w('hel', 'pers', '.py'),
    ]).length === 0,
    'обычное имя файла без их каталога в имени файла — не находка',
  );
  expect(
    audit({ 'docs/x.ru.md': 'на стороне платформы схема запроса отбрасывает поле `tools`\n' })
      .length === 0,
    'инженерный факт без адреса — не находка',
  );
  expect(
    audit({ 'apps/web/src/x.tsx': "const mod = 'Mod-s';\nconst box = 'sandbox';\n" }).length === 0,
    'sandbox и Mod-s — не находки',
  );
  expect(
    audit({
      'docs/LIMITATIONS-PROVIDERS.ru.md': `чужой формат ${w('по исходни', 'кам')} панель не пишет\n`,
    }).length === 0,
    `«${w('по исходни', 'кам')}» без платформы и контура — не находка`,
  );
  expect(
    audit({ 'tools/x.mjs': "const f = ['rou', 'ter', '.py'].join('');\n" }).length === 0,
    'имя, собранное из частей, — не находка',
  );
  console.log(failed ? `\n✕ самопроверка провалена: ${failed}` : '\n✓ сторож умеет краснеть');
  return failed;
}

if (process.argv.includes('--selftest')) process.exit(selftest() ? 1 : 0);

const paths = listPaths();
const contents = {};
for (const file of paths) {
  const full = join(ROOT, file);
  if (!statSync(full).isFile()) continue;
  let source;
  try {
    source = readFileSync(full, 'utf8');
  } catch {
    continue;
  }
  if (source.includes(String.fromCharCode(0))) continue; // двоичные файлы цитат не несут
  contents[file] = source;
}
const problems = [...audit(contents), ...auditPaths(paths)];

console.log(`просмотрено файлов: ${Object.keys(contents).length}`);
if (problems.length) {
  console.log(
    `\n✕ цитаты чужого репозитория (${problems.length}):\n${problems.map((p) => `  ${p}`).join('\n')}`,
  );
  console.log(
    '\nОставьте ФАКТ, уберите АДРЕС: «на стороне платформы схема запроса отбрасывает поле `tools`» вместо имени их модуля, файла и строки. Знание, которому место только на этой машине, живёт в `.agent/private/` — он вне git.',
  );
  process.exit(1);
}
console.log('✓ цитат чужого репозитория нет ни в файлах, ни в их именах');
