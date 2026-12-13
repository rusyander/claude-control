import { own } from '../../../lib/own.ts';
import { attachedShort, colonOption, equalsOption } from './option-word.ts';

/**
 * Слова-образцы, которые команда сверяет с именами, а не открывает и не пишет: значение
 * `--exclude-dir=.git` у `grep`, `--exclude .git` у `tar`/`rsync`, `-Exclude .git` у PowerShell,
 * операнд `-path`/`-name` у `find`. Суд записи (`descendantsOnly`) их не судит: исключение каталога
 * его не трогает.
 *
 * Образец — только значение опции, которая у ЭТОЙ команды значение берёт (таблица ниже, по
 * справке каждой программы), и только при точном написании опции. Флаг без значения с похожим
 * именем (`tee --ignore-interrupts`, `rsync --ignore-existing`, `tar --exclude-vcs`) следующее
 * слово образцом не делает: оно судится как путь. Неизвестная опция — флаг (fail-closed).
 *
 * Образцы, которые ВЫБИРАЮТ найденное (`find -path`, `Get-ChildItem -Filter`), решают, что
 * получит следующая программа. Они образцы, только пока вывод никто не читает: у `find` с
 * действием над найденным (`-delete`, `-exec` …) и у команды, чей вывод уходит по трубе, в
 * подстановку или в файл (`consumed`), они судятся как пути.
 */

/**
 * Опции со значением-образцом (или файлом списка образцов, который команда только читает).
 * Исключение каталога безопасно и при чтении вывода: исключённое в вывод не попадёт.
 * - GNU grep (`grep --help`): `--exclude=GLOB`, `--exclude-from=FILE`, `--exclude-dir=GLOB`,
 *   `--include=GLOB`; `-i`/`--ignore-case` — флаг.
 * - ripgrep (`rg --help`): `-g/--glob`, `--iglob`, `--ignore-file`; `--ignore-case` — флаг.
 * - ag (`ag --help`): `--ignore`, `--ignore-dir`, `-p/--path-to-ignore`, `-G/--file-search-regex`.
 * - fd (`fd --help`): `-E/--exclude`, `--ignore-file`; `-I/--no-ignore`, `-i` — флаги.
 * - rsync (`man rsync`): `--exclude`, `--include`, `--exclude-from`, `--include-from`,
 *   `-f/--filter`; `--ignore-existing`, `--ignore-times`, `--ignore-errors`, `-C/--cvs-exclude`,
 *   `--delete-excluded` — флаги.
 * - GNU tar (`tar --help`): `--exclude`, `-X/--exclude-from`, `--exclude-tag[-under|-all]`,
 *   `--exclude-ignore[-recursive]`; bsdtar ещё `--include`. `--exclude-vcs`, `--exclude-caches*`,
 *   `--exclude-backups`, `--ignore-*` — флаги.
 * - du (`du --help`): `--exclude`, `-X/--exclude-from`. diff (`diff --help`): `-x/--exclude`,
 *   `-X/--exclude-from`. tree (`man tree`): `-I`, `-P`.
 */
const GREP = ['--exclude', '--exclude-from', '--exclude-dir', '--include'];
const TAR = [
  '--exclude',
  '-X',
  '--exclude-from',
  '--exclude-tag',
  '--exclude-tag-under',
  '--exclude-tag-all',
  '--exclude-ignore',
  '--exclude-ignore-recursive',
  '--include',
];
const FD = ['-E', '--exclude', '--ignore-file'];
const EXCLUDING: Record<string, readonly string[]> = {
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  rg: ['-g', '--glob', '--iglob', '--ignore-file'],
  ag: ['--ignore', '--ignore-dir', '-p', '--path-to-ignore', '-G', '--file-search-regex'],
  fd: FD,
  fdfind: FD,
  rsync: ['--exclude', '--include', '--exclude-from', '--include-from', '-f', '--filter'],
  tar: TAR,
  bsdtar: TAR,
  du: ['--exclude', '-X', '--exclude-from'],
  diff: ['-x', '--exclude', '-X', '--exclude-from'],
  tree: ['-I', '-P'],
};

/**
 * Опции-выборки: значение решает, ЧТО команда выведет следующей программе. GNU `ls`
 * (`-I/--ignore`, `--hide`); `Get-ChildItem`/`Get-Item` PowerShell (`-Exclude`, `-Include`,
 * `-Filter`; `ls`, `dir`, `gci`, `gi` — их псевдонимы). У PowerShell `-Exclude` с `-Recurse`
 * отсекает только имя, не обход: дети исключённого каталога в выводе остаются.
 */
const PS_SELECT = ['-exclude', '-include', '-filter'];
const SELECTING: Record<string, { gnu: readonly string[]; ps: boolean }> = {
  ls: { gnu: ['-I', '--ignore', '--hide'], ps: true },
  dir: { gnu: [], ps: true },
  'get-childitem': { gnu: [], ps: true },
  gci: { gnu: [], ps: true },
  'get-item': { gnu: [], ps: true },
  gi: { gnu: [], ps: true },
};

/** Предикаты `find`, чей операнд — образец имени или пути. */
const FIND_PATTERNS = new Set([
  '-path',
  '-ipath',
  '-name',
  '-iname',
  '-wholename',
  '-iwholename',
  '-regex',
  '-iregex',
  '-lname',
  '-ilname',
]);

/** Действия `find` над найденным: с ними образец решает, что будет удалено или исполнено. */
const FIND_ACTIONS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

/** Опция `option` берёт значение-образец у команды с этими опциями (`ps` — без регистра). */
function valued(option: string, gnu: readonly string[], ps: boolean): boolean {
  return gnu.includes(option) || (ps && PS_SELECT.includes(option.toLowerCase()));
}

/**
 * Слово само несёт значение опции-образца: `--exclude-dir=.git`, `-Exclude:.git` (PowerShell),
 * `-x.git` (короткая опция со значением вплотную).
 */
function inlineValue(word: string, gnu: readonly string[], ps: boolean): boolean {
  const eq = equalsOption(word);
  if (eq) return valued(eq.name, gnu, ps);
  const colon = colonOption(word);
  if (colon && ps && valued(colon.name, [], ps)) return true;
  const short = attachedShort(word);
  return short !== null && gnu.includes(short.name);
}

/**
 * Номера слов команды `words` (с именем `head`), которые — только образцы. `consumed` — вывод
 * команды читает другая программа (труба, подстановка, файл): выборки тогда — цели.
 */
export function patternOperands(
  head: string,
  words: readonly string[],
  consumed = false,
): Set<number> {
  const out = new Set<number>();
  const excluding = own(EXCLUDING, head);
  // Из записи читаются только `gnu` и `ps`: у члена прототипа их нет — выборка пуста, как у неизвестной.
  const selecting = consumed ? undefined : SELECTING[head];
  const gnu = excluding ?? selecting?.gnu ?? [];
  const ps = selecting?.ps ?? false;
  const find = head === 'find' && !consumed && !words.some((w) => FIND_ACTIONS.has(w));
  words.forEach((text, k) => {
    const prev = words[k - 1] ?? '';
    // Значение отдельным словом — после опции, которая сама не значение предыдущей опции.
    const afterOption = valued(prev, gnu, ps) && !out.has(k - 1);
    if (inlineValue(text, gnu, ps) || afterOption) out.add(k);
    else if (find && FIND_PATTERNS.has(prev)) out.add(k);
  });
  return out;
}
