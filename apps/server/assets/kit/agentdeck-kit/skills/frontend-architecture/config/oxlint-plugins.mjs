// oxlint JS plugin (`jsPlugins` in .oxlintrc.json, name `eslint-js`): the ESLint and
// typescript-eslint rules oxlint lacks (`no-restricted-syntax` with esquery selectors) or whose oxlint
// twin catches something else. It loads THEIR OWN implementation from the `eslint` and
// `typescript-eslint` packages — what was caught is caught by the same code, not a retelling.
// Needs `eslint` and `typescript-eslint` as devDependencies (rule libraries only; ESLint never runs).
// JS-plugin rules run single-threaded (~35 s vs 0.5 s native on a large repo): keep this list short
// and shard oxlint across processes when the tree is big.
//
// Default export — that is how oxlint loads a plugin; the default-export ban covers `src/` only.

import { builtinRules } from 'eslint/use-at-your-own-risk';
import tseslint from 'typescript-eslint';

// Where the oxlint twins diverge from ESLint (checked with planted violations):
// `no-unsafe-optional-chaining` sees through `as` (`(a?.b as T).c`), `no-useless-assignment` fires
// falsely, `no-undef` does not read a `/* global … */` comment, `no-dupe-args` and `no-octal` do not
// exist in oxlint at all (syntax errors in strict code, but CommonJS files are sloppy mode),
// `no-unused-vars` misses unused `declare class`, `declare function`, `declare module X {}`.
export const ESLINT_CORE_RULES = [
  'no-restricted-syntax',
  'no-undef',
  'no-useless-assignment',
  'no-unsafe-optional-chaining',
  'no-dupe-args',
  'no-octal',
];
export const TYPESCRIPT_ESLINT_RULES = ['no-unused-vars'];

/** Rule by name; a missing one fails loading instead of a check that silently vanished. */
function pick(source, name, rule) {
  if (!rule) throw new Error(`oxlint-plugins: ${source} has no rule ${name}`);
  return rule;
}

/**
 * Names from `/* global a, b:writable -- reason *\/` comments (and `globals`). ESLint declares them
 * itself before running rules; the oxlint JS-plugin runtime does not, so `no-undef` gets them here.
 * `name:off` removes a global — as in ESLint.
 */
export function commentGlobals(sourceCode) {
  const names = new Set();
  for (const comment of sourceCode.getAllComments()) {
    if (comment.type !== 'Block') continue;
    const match = /^\s*globals?\s([\s\S]*)$/u.exec(comment.value);
    if (!match) continue;
    const body = match[1].split(/\s-{2,}\s/u)[0];
    for (const item of body.split(/[\s,]+/u)) {
      if (!item) continue;
      const [name, value] = item.split(':');
      if (value?.trim() === 'off') names.delete(name);
      else names.add(name);
    }
  }
  return names;
}

/** ESLint `no-undef` that stays quiet about names declared by a `/* global *\/` comment. */
function noUndefWithCommentGlobals(rule) {
  return {
    meta: rule.meta,
    create(context) {
      const declared = commentGlobals(context.sourceCode);
      if (declared.size === 0) return rule.create(context);
      // The oxlint context is frozen: `report` can only be swapped in a view over an empty target.
      const report = (descriptor) => {
        const name = descriptor.data?.name ?? descriptor.node?.name;
        if (!declared.has(name)) context.report(descriptor);
      };
      const view = new Proxy(
        {},
        {
          get(_target, key) {
            if (key === 'report') return report;
            const value = Reflect.get(context, key, context);
            return typeof value === 'function' ? value.bind(context) : value;
          },
        },
      );
      return rule.create(view);
    },
  };
}

const coreRules = ESLINT_CORE_RULES.map((name) => {
  const rule = pick('eslint', name, builtinRules.get(name));
  return [name, name === 'no-undef' ? noUndefWithCommentGlobals(rule) : rule];
});
const typescriptRules = TYPESCRIPT_ESLINT_RULES.map((name) => [
  name,
  pick('typescript-eslint', name, tseslint.plugin.rules[name]),
]);

export default {
  meta: { name: 'eslint-js' },
  rules: Object.fromEntries([...coreRules, ...typescriptRules]),
};
