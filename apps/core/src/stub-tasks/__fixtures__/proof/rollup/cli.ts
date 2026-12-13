import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { LEG_NAMES } from './legs.ts';
import { loadLeg, loadRuns, localLegOf } from './load.ts';
import { renderMarkdown } from './render.ts';
import { rollupOf } from './rollup.ts';
import type { Legs } from './rollup.types.ts';

/**
 * Сводка чисел этапа 13 (P14) — зовёт `tools/qa/proof-numbers.mjs` ребёнком под strip-types.
 *
 *   cli.ts --dir <эталон|плечо|прогон> --out <каталог> [--solo <плечо>] [--fallback <плечо>]
 *          [--noise <плечо>] [--observer <json>] [--local <плечо P11>] [--sse <json>] [--p4a <json>]
 *
 * Пишет `<out>/numbers.json` и `<out>/numbers.md`, в stdout — одна строка JSON-итога.
 */

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const json = <T>(file: string | undefined): T | undefined =>
  file ? (JSON.parse(readFileSync(file, 'utf8')) as T) : undefined;

const USAGE = `Сводка чисел этапа 13 (P14) по прогонам доказательства.

  proof-numbers.mjs --dir <эталон|плечо|прогон> --out <каталог>
                    [--solo <плечо P7 solo>] [--fallback <плечо P7 fallback>]
                    [--noise <плечо P7 noise: повтор базы, полоса шума>]
                    [--local <плечо P11>] [--observer <json>] [--sse <json>] [--p4a <json>]

Пишет <out>/numbers.json и <out>/numbers.md; в stdout — строка JSON-итога. На задачу берётся
самый поздний читаемый прогон. Каталог без прогонов — ошибка (код 1).
`;

/** Каталог без единого читаемого прогона — ошибка с причиной, а не пустая сводка с кодом 0. */
function loadOrFail<T extends { runs: unknown[]; errors: string[] }>(
  what: string,
  dir: string,
  load: (d: string) => T,
): T {
  const loaded = load(dir);
  if (loaded.runs.length === 0)
    throw new Error(
      loaded.errors.length
        ? `${what} «${basename(dir)}»: ни одного читаемого прогона (${loaded.errors.length} с ошибкой run.json)`
        : `${what} «${basename(dir)}»: прогонов нет — ни run.json, ни MANIFEST.json, ни подкаталогов с run.json`,
    );
  return loaded;
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

try {
  const dir = opt('--dir');
  const out = opt('--out');
  if (!dir || !out) throw new Error('нужны --dir <каталог прогонов> и --out <каталог> (--help)');
  const legs: Legs = {};
  const legErrors: string[] = [];
  for (const name of LEG_NAMES) {
    const legDir = opt(`--${name}`);
    if (!legDir) continue;
    const leg = loadOrFail(`нога ${name}`, legDir, (d) => loadLeg(name, d));
    legs[name] = leg.runs;
    legs.legReplaced = { ...legs.legReplaced, [name]: leg.replaced };
    legErrors.push(...leg.errors);
  }
  const observer = json<Legs['observer']>(opt('--observer'));
  const local = opt('--local');
  const sse = json<Legs['sse']>(opt('--sse'));
  const p4a = json<Legs['p4a']>(opt('--p4a'));
  if (observer) legs.observer = observer;
  if (local) legs.local = localLegOf(local);
  if (sse) legs.sse = sse;
  if (p4a) legs.p4a = p4a;
  const { input, runs, errors } = loadOrFail('каталог прогонов', dir, (d) => loadRuns(d));
  const rollup = rollupOf(input, runs, legs, [...errors, ...legErrors]);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'numbers.json'), `${JSON.stringify(rollup, null, 2)}\n`);
  writeFileSync(join(out, 'numbers.md'), renderMarkdown(rollup));
  const metrics = rollup.items.flatMap((i) => i.metrics);
  const count = (s: string) => metrics.filter((m) => m.status === s).length;
  process.stdout.write(
    `${JSON.stringify({
      tasks: rollup.tasks.length,
      superseded: rollup.input.superseded,
      measured: count('measured'),
      notProven: count('not-proven'),
      notChecked: count('not-checked'),
      econ: rollup.econ.verdict,
      errors: rollup.errors.length,
    })}\n`,
  );
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exitCode = 1;
}
