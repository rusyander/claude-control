import { baseName, joinRel, type ViewIndex } from './view.ts';

/**
 * Объявил ли Python-проект pytest (04:46-47): иначе каталог tests/ гоняется штатным unittest —
 * `python -m pytest` без установленного pytest упал бы «No module named pytest», и красный был бы
 * про окружение, а не про код.
 */

/** `pytest` (и `pytest-*` — плагины тянут его самого) как зависимость в строке манифеста. */
const PYTEST_DEP = /(^|["'\s,[(])pytest([-\s<>=!~;[\],"')]|$)/m;

const REQUIREMENTS = /^requirements([-_.][\w-]+)?\.txt$/;

/**
 * Значение аргумента setup(): список/словарь в скобках от `at` до парной закрывающей. Строки
 * пропускаются целиком — скобка внутри строки пары не ломает.
 */
function bracketed(text: string, at: number): string | null {
  const open = text[at];
  if (open !== '[' && open !== '{' && open !== '(') return null;
  let depth = 0;
  let quote = '';
  for (let i = at; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{' || ch === '(') depth++;
    else if (ch === ']' || ch === '}' || ch === ')') {
      depth--;
      if (depth === 0) return text.slice(at, i + 1);
    }
  }
  return null;
}

/**
 * setup.py: pytest в `install_requires`, `extras_require` или `tests_require` — литералом или
 * именем списка, присвоенного выше (`REQUIRES = [...]`, `install_requires=REQUIRES`). pytest в
 * другом месте файла (комментарий, `setup_requires`, `cmdclass`) объявлением не считается.
 */
export function setupPyDeclaresPytest(text: string): boolean {
  for (const m of text.matchAll(/\b(?:install_requires|extras_require|tests_require)\s*=\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    let value = bracketed(text, at);
    if (value === null) {
      const name = /^[A-Za-z_]\w*/.exec(text.slice(at))?.[0];
      const assigned = name
        ? new RegExp(`^${name}\\s*=\\s*`, 'm').exec(text.slice(0, m.index))
        : null;
      if (assigned) value = bracketed(text, assigned.index + assigned[0].length);
    }
    if (value !== null && PYTEST_DEP.test(value.replace(/#.*$/gm, ''))) return true;
  }
  return false;
}

/**
 * pytest объявлен проектом: конфиг (`[tool.pytest*]`, pytest.ini, conftest.py, setup.cfg
 * `[tool:pytest]`, tox.ini) или зависимость (pyproject, Pipfile, setup.cfg, setup.py,
 * requirements*.txt в корне и любой *.txt в requirements/).
 */
export function pytestDeclared(view: ViewIndex, root: string, pyproject: string): boolean {
  if (/^\s*\[tool\.pytest\b/m.test(pyproject) || PYTEST_DEP.test(pyproject)) return true;
  if (['pytest.ini', 'conftest.py', 'tests/conftest.py'].some((n) => view.has(joinRel(root, n))))
    return true;
  const setupCfg = view.text(joinRel(root, 'setup.cfg')) ?? '';
  if (/\[tool:pytest\]/.test(setupCfg) || PYTEST_DEP.test(setupCfg)) return true;
  const tox = view.text(joinRel(root, 'tox.ini')) ?? '';
  if (/\[pytest\]/.test(tox) || PYTEST_DEP.test(tox)) return true;
  if (/^\s*"?pytest[-\w]*"?\s*=/m.test(view.text(joinRel(root, 'Pipfile')) ?? '')) return true;
  if (setupPyDeclaresPytest(view.text(joinRel(root, 'setup.py')) ?? '')) return true;
  // Строка-комментарий `# pytest` в requirements — не зависимость.
  const declares = (text: string | null | undefined): boolean =>
    PYTEST_DEP.test((text ?? '').replace(/#.*$/gm, ''));
  if (view.inDir(root).some((f) => REQUIREMENTS.test(baseName(f.path)) && declares(f.text)))
    return true;
  return view
    .inDir(joinRel(root, 'requirements'))
    .some((f) => f.path.endsWith('.txt') && declares(f.text));
}
