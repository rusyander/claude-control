import type { Metric, Rollup, Table } from './rollup.types.ts';

/**
 * Человеческая таблица сводки P14 (русский, без локальных путей). Число показывается только
 * доказанным; ниже порога — «не доказано (n=…)», без нужной ноги — «не проверено — …».
 */

const fmt = (m: Metric): string => {
  if (m.status === 'not-checked') return `не проверено — ${m.why ?? 'нет данных'}`;
  const n = m.tasks === undefined ? `n=${m.n}` : `n=${m.n}, задач ${m.tasks}`;
  if (m.status === 'not-proven' || m.value === null) return `не доказано (${n})`;
  const v = m.value;
  const text =
    m.unit === 'share'
      ? `${(v * 100).toFixed(1)} %`
      : m.unit === 'ms'
        ? `${(v / 1000).toFixed(1)} с`
        : m.unit === 'ratio'
          ? `×${v.toFixed(2)}`
          : String(v);
  return `${text} (${n})`;
};

const cell = (v: string | number | boolean | null): string =>
  v === null ? '—' : typeof v === 'boolean' ? (v ? 'да' : 'нет') : String(v).replaceAll('|', '\\|');

function table(head: string[], rows: (string | number | boolean | null)[][]): string[] {
  return [
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ];
}

const shas = (list: readonly string[]): string =>
  list.length ? list.map((s) => s.slice(0, 12)).join(', ') : 'не записан';
const ratio = (x: number | null): string => (x === null ? '—' : `×${x.toFixed(2)}`);
const bandText = (b: [number, number] | null): string =>
  b === null ? 'нет' : `[${b[0].toFixed(2)}, ${b[1].toFixed(2)}]`;
const minutes = (ms: unknown) => (typeof ms === 'number' ? Math.round(ms / 60_000) : null);
const verdict = (v: unknown) => (v === true ? 'принят' : v === false ? 'не принят' : null);

const ECON_VERDICT = { proven: 'доказано', 'not-proven': 'не доказано', failed: 'провал' } as const;

export function renderMarkdown(r: Rollup): string {
  const src =
    r.input.kind === 'frozen'
      ? `замороженный эталон плеча «${r.input.arm ?? '?'}»`
      : r.input.kind === 'arm'
        ? `плечо «${r.input.arm ?? '?'}»`
        : 'один прогон';
  const out: string[] = [
    '# Числа этапа 13',
    '',
    `Источник: ${src}; задач: ${r.tasks.length} (по одному прогону на задачу; более ранних прогонов отброшено: ${r.input.superseded}).`,
    'Правило выбора: на задачу — самый поздний читаемый прогон; каждый более поздний с непрочитанным журналом или `run.json` назван в «Ошибки чтения», вместо них взят прежний читаемый.',
    ...(r.input.replaced
      ? [
          `Пропущено поздних прогонов с непрочитанным журналом (вместо них взят прежний читаемый): ${r.input.replaced}.`,
        ]
      : []),
    ...Object.entries(r.input.legReplaced)
      .filter(([, n]) => n)
      .map(
        ([leg, n]) =>
          `В ноге ${leg} пропущено поздних прогонов с непрочитанным журналом (вместо них взят прежний читаемый): ${n}.`,
      ),
    ...(r.input.uncounted
      ? [
          `Вне чисел: ${r.input.uncounted} — журнал не прочитан (прогон в таблице задач, в n не идёт; причина — в «Ошибки чтения»).`,
        ]
      : []),
    ...Object.entries(r.input.legUncounted)
      .filter(([, n]) => n)
      .map(
        ([leg, n]) =>
          `Вне чисел в ноге ${leg}: ${n} — журнал не прочитан (в пары не идёт; причина — в «Ошибки чтения»).`,
      ),
    `Код прогонов (treeSha): ${shas(r.input.treeShas)}.`,
    ...(Object.keys(r.input.legTreeShas).length
      ? [
          `Код ног (treeSha): ${Object.entries(r.input.legTreeShas)
            .map(([leg, list]) => `${leg} ${shas(list)}`)
            .join(', ')}.`,
        ]
      : []),
    `Порог доказательства: n ≥ ${r.minN}; ниже — «не доказано (n=…)», число не показывается.`,
    '',
    '## Задачи',
    '',
    ...table(
      [
        'Задача',
        'Метка автора',
        'Класс ядра',
        'Дорога',
        'Итог',
        'Скрытые тесты',
        'Мин',
        'Токены бюджета',
        'Оценка',
        'Сеансы',
        'Единицы',
        'Шаги',
        'Переделки',
        'Вопросы',
        'Вмешательства',
        'Агенты',
        'Неизвестный расход',
        'В числах',
      ],
      r.tasks.map((t) => [
        t.libraryId ?? null,
        t.authorClass ?? null,
        t.classifierClass ?? null,
        t.road ?? null,
        verdict(t.passed),
        verdict(t.hidden),
        minutes(t.wallMs),
        t.spentTokens ?? null,
        t.estimateTokens ?? null,
        t.sessions ?? null,
        t.units ?? null,
        t.steps ?? null,
        t.rework ?? null,
        t.asks ?? null,
        t.interventions ?? null,
        t.agents ?? null,
        typeof t.unknownShare === 'number' ? `${(t.unknownShare * 100).toFixed(1)} %` : null,
        t.counted === true,
      ]),
    ),
  ];
  for (const it of r.items) {
    out.push('', `## ${it.id}. ${it.title}`, '');
    for (const m of it.metrics) out.push(`- ${m.name}: ${fmt(m)}`);
    for (const t of it.tables as Table[]) out.push('', `${t.title}:`, '', ...table(t.head, t.rows));
    for (const n of it.notes) out.push('', `Примечание: ${n}.`);
  }
  out.push('', '## Полоса шума (повторы P7)', '');
  if (!r.noise) out.push('не проверено — нет прогона P7 noise');
  else {
    const nz = r.noise;
    out.push(
      `- повторов с базой: ${nz.n}`,
      `- полоса: токены ${bandText(nz.band.tokens)}, время ${bandText(nz.band.wall)}, взвешенная цена ${bandText(nz.band.relCostW)} — калибровка по ${nz.n} повторам, не доказательство`,
      '',
      ...table(
        [
          'Задача',
          'Итог базы',
          'Итог повтора',
          'Токены базы',
          'Токены повтора',
          'Токены повтор / база',
          'Мин базы',
          'Мин повтора',
          'Время повтор / база',
          'Взв. цена базы',
          'Взв. цена повтора',
          'Цена повтор / база',
          'Единицы',
          'Класс ядра',
        ],
        nz.rows.map((x) => [
          x.libraryId,
          verdict(x.passed[0]),
          verdict(x.passed[1]),
          x.spentTokens[0],
          x.spentTokens[1],
          ratio(x.ratios.tokens),
          minutes(x.wallMs[0]),
          minutes(x.wallMs[1]),
          ratio(x.ratios.wall),
          Math.round(x.relCostW[0]),
          Math.round(x.relCostW[1]),
          ratio(x.ratios.relCostW),
          `${x.units[0]} / ${x.units[1]}`,
          `${x.cls[0] ?? '—'} / ${x.cls[1] ?? '—'}`,
        ]),
      ),
    );
  }
  const e = r.econ;
  // Ниже порога пар числа оракула (согласие, полосы групп) остаются только в JSON: «< 20 —
  // не доказано, без числа» держит и этот раздел.
  const enough = e.pairs >= e.minPairs;
  out.push(
    '',
    '## Экономика продолжения (оракул P14 на журналах)',
    '',
    enough
      ? `- вердикт: ${ECON_VERDICT[e.verdict]} (пар ${e.pairs}, согласие порядка ${(e.agreement * 100).toFixed(1)} %)`
      : `- вердикт: не доказано (пар ${e.pairs} < ${e.minPairs}; согласие и полосы групп не показываются)`,
    `- образцы: возвратов ${e.samples.resumes}, новых сеансов ${e.samples.fresh}, сеансов с ходами ${e.samples.sessions}`,
    ...e.groups.map(
      (g) =>
        `- группа ${g.group}: n=${g.n}${!enough ? '' : g.n >= 5 ? `, измерено/предсказано [${g.p10}, ${g.p90}]` : ' — меньше 5, не судится'}`,
    ),
    ...e.reasons.map((x) => `- причина: ${x}`),
    ...e.gaps.map((x) => `- пробел данных: ${x}`),
  );
  if (r.errors.length)
    out.push(
      '',
      '## Ошибки чтения',
      '',
      'Пути машины заменены на «<путь>». Предел: у пути, что кончается папкой с пробелом в имени и без расширения, слово после последнего пробела остаётся.',
      '',
      ...r.errors.map((x) => `- ${x}`),
    );
  return `${out.join('\n')}\n`;
}
