/**
 * Живые ноги этапа 13 (P10) — то, что этап 12 построил, а прогоны P1–P9 не прошли: заметки к правкам
 * в чате перехвата одним сообщением, выбор элемента в окне сайта на Vite-приложении синтетического
 * репозитория, записанный сценарий (повтор без модели и одно расхождение после правки интерфейса),
 * карточка лимита. Каждая нога — одноразовый стенд доказательства (своя панель, своё ядро, свой дом;
 * :5178/:8888 и настоящий `~/.claude` не трогаются), Playwright ведёт панель стенда, суд читает
 * журналы ядра и DOM; каждое ожидание ограничено и падает по имени.
 *
 * Запуск: `node tools/qa/proof-live-legs.mjs --leg diff-notes|preview-pick|replay|limit-card
 * [--dry|--real] [--sabotage <имя>]`. `--dry` (по умолчанию) — модель-заглушка `proof/live/model.mjs`;
 * `--real` — настоящая модель через дом ядра человека (вход CLI — его). `--sabotage` портит прогон
 * нарочно, чтобы суд покраснел: `double-send` (diff-notes — второе сообщение), `model-call`
 * (replay — вызов модели во время повтора). Протокол — `.agent/proof-runs/live-<режим>/<нога>-<время>/`
 * (`run.log`, `verdict.json`, кадры). Код выхода: 0 — сходится, 1 — провал, 2 — не проверено.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Синтетический репозиторий и модули ядра — TypeScript: нужен strip-types.
if (!process.execArgv.includes('--experimental-strip-types')) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', self, ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  process.exit(r.status ?? 1);
}

const LEGS = {
  'diff-notes': ['./proof/live/leg-diff-notes.mjs', 'legDiffNotes', ['double-send']],
  'preview-pick': ['./proof/live/leg-preview-pick.mjs', 'legPreviewPick', []],
  replay: ['./proof/live/leg-replay.mjs', 'legReplay', ['model-call']],
  'limit-card': ['./proof/live/leg-limit-card.mjs', 'legLimitCard', []],
};

function parseArgs(argv) {
  const opts = { leg: '', dry: true, sabotage: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--leg') opts.leg = argv[++i] ?? '';
    else if (a === '--dry') opts.dry = true;
    else if (a === '--real') opts.dry = false;
    else if (a === '--sabotage') opts.sabotage = argv[++i] ?? '';
    else throw new Error(`неизвестный ключ ${a}`);
  }
  if (!LEGS[opts.leg])
    throw new Error(`--leg: одна из ${Object.keys(LEGS).join(', ')} (дано «${opts.leg}»)`);
  if (opts.sabotage && !LEGS[opts.leg][2].includes(opts.sabotage))
    throw new Error(`--sabotage ${opts.sabotage}: у ноги ${opts.leg} нет такой порчи`);
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const { REPO, runLog, EXIT } = await import('./proof/live/common.mjs');
const { NotChecked } = await import('./throwaway-stand.mjs');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = runLog(
  join(
    REPO,
    '.agent/proof-runs',
    `live-${opts.dry ? 'dry' : 'real'}`,
    `${opts.leg}${opts.sabotage ? `-sabotage-${opts.sabotage}` : ''}-${stamp}`,
  ),
);
out.line(
  `нога ${opts.leg}, режим ${opts.dry ? '--dry' : '--real'}${opts.sabotage ? `, порча ${opts.sabotage}` : ''}`,
);

let code;
try {
  const { chromium } = await import('playwright');
  const [file, name] = LEGS[opts.leg];
  const leg = (await import(file))[name];
  const verdict = await leg({
    dry: opts.dry,
    sabotage: opts.sabotage,
    log: out,
    out,
    chromium,
  });
  for (const c of verdict.checks)
    out.line(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.ok || !c.detail ? '' : `\n      ${c.detail}`}`);
  const ok = verdict.checks.every((c) => c.ok);
  out.json('verdict.json', {
    leg: opts.leg,
    dry: opts.dry,
    sabotage: opts.sabotage,
    ok,
    ...verdict,
  });
  out.line(ok ? 'Всё сходится.' : `Провалов: ${verdict.checks.filter((c) => !c.ok).length}`);
  code = ok ? EXIT.ok : EXIT.fail;
} catch (err) {
  const notChecked = err instanceof NotChecked;
  out.line(`${notChecked ? 'не проверено' : 'ПРОВАЛ'}: ${err?.stack ?? err}`);
  out.json('verdict.json', {
    leg: opts.leg,
    dry: opts.dry,
    sabotage: opts.sabotage,
    ok: false,
    error: String(err?.message ?? err),
  });
  code = notChecked ? EXIT.notChecked : EXIT.fail;
}
out.line(`протокол: ${out.dir}`);
process.exit(code);
