import { SECRET_MASK } from '@agentdeck/dlp/secret-mask';
import { describe, expect, it } from 'vitest';
import { BIN_BUDGET, BriefOverBudget, buildBrief, KIND_TOTAL } from './brief.ts';
import type { Brief, BriefPart } from './brief.types.ts';
import { fusionPart } from './fusion.ts';
import { requirementHead, requirementsText } from './rows.ts';

/**
 * Укладка брифа помеченным срезом (`fitBudget`, 03:136): уступают только части без своего предела,
 * голова остаётся, пока есть место, метка держит место заранее; требования ужимаются только своим
 * правилом (`requirementsText`): id, вердикт и заметки каждого пункта остаются; счёт масок — по
 * показанному, а не по срезанному.
 */

const part = (id: BriefPart['id'], text: string): BriefPart => ({ id, text, from: 'test' });
const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

const blockOf = (brief: Brief, id: string): string => {
  const at = brief.text.indexOf(`## ${id}\n`);
  if (at < 0) return '';
  const next = brief.text.indexOf('\n\n## ', at + 1);
  return brief.text.slice(at, next < 0 ? undefined : next);
};

const HOOK_HEAD = "The user's own hooks refused these actions in earlier steps of this unit.";
const hookRows = (n: number): string =>
  [HOOK_HEAD, ...Array.from({ length: n }, (_, i) => `- hook-${i}: ${'r'.repeat(90)}`)].join('\n');

/** Блок среза отказов хуков с одной показанной строкой больше: строка — 100 байт и перевод строки. */
function oneMoreRow(block: string): string {
  const m = /\n… \[(\d+) more lines?, (\d+) bytes, cut to fit the brief budget\]$/.exec(block)!;
  const left = Number(m[1]) - 1;
  const rest = Number(m[2]) - 101;
  return `${block.slice(0, m.index)}\n${'x'.repeat(100)}\n… [${left} more line${left === 1 ? '' : 's'}, ${rest} bytes, cut to fit the brief budget]`;
}

const IDS = Array.from(
  { length: 9 },
  (_, i) => `01920000-0000-7000-8000-00000000c${String(i).padStart(3, '0')}`,
);
const CLAIM = 'Report each requirement by its id (never by R-number): covered with record ids.';
const requirements = (): BriefPart =>
  part(
    'requirements',
    requirementsText(
      IDS.map((id, i) => ({
        head: requirementHead(i + 1, id, 'open'),
        text: `point ${i + 1}: ${'the amount formatter honours minorUnits '.repeat(4)}`,
      })),
      [CLAIM],
      BIN_BUDGET.requirements - bytes('## requirements\n'),
    ),
  );

describe('fitBudget: marked cut of the parts without a producer budget', () => {
  it('the cut keeps the head and every row that fits beside the reserved mark, for every room size', () => {
    // Убивает мутант «метка без запаса места»: без запаса срез переходит бюджет на длину метки, и
    // укладка сжимает часть до одной метки — голова теряется.
    for (let f = 2200; f < 2320; f += 3) {
      const brief = buildBrief(
        [part('findings', 'f'.repeat(f)), part('handoff', hookRows(12))],
        'fix',
      );
      const handoff = blockOf(brief, 'handoff');
      const room = BIN_BUDGET['unit-state'] - bytes(`## findings\n${'f'.repeat(f)}`);
      expect(bytes(handoff), `findings ${f}`).toBeLessThanOrEqual(room);
      expect(handoff, `findings ${f}`).toMatch(new RegExp(`^## handoff\\n${HOOK_HEAD}\\n`));
      // Ни одна влезающая строка не выброшена: тот же срез на строку длиннее уже не входит.
      expect(bytes(oneMoreRow(handoff)), `findings ${f}`).toBeGreaterThan(room);
    }
  });

  it('with no room for a head the part collapses to a one-line mark; at the true producer caps both yielders fit', () => {
    // Замечания 2300 + прошлая попытка 600 — пределы их производителей: остаётся 68 байт.
    const brief = buildBrief(
      [
        part('handoff', hookRows(12)),
        part('findings', 'f'.repeat(2300)),
        part('previous-attempt', 'p'.repeat(600)),
        part('external-edits', ['The human changed these paths:', ...IDS].join('\n')),
      ],
      'fix',
    );
    expect(blockOf(brief, 'handoff')).toBe('## handoff\n… [13 lines cut]');
    expect(blockOf(brief, 'external-edits')).toBe('## external-edits\n… [10 lines cut]');
    expect(brief.bytes).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
  });

  it('kind total: knowledge yields before requirements; requirements shrink their texts only — every id, verdict and note stays', () => {
    const knowledge = part(
      'knowledge',
      Array.from({ length: 6 }, (_, i) => `skill s-${i}: ${'k'.repeat(140)}`).join('\n'),
    );
    const req = requirements();
    // Малый перебор: хватает знаний, требования целы.
    const small = buildBrief(
      [part('step', 's'.repeat(1990)), knowledge, req, part('findings', 'f'.repeat(1500))],
      'fix',
    );
    expect(small.bytes).toBeLessThanOrEqual(KIND_TOTAL.fix!);
    expect(blockOf(small, 'requirements')).toBe(`## requirements\n${req.text}`);
    expect(blockOf(small, 'knowledge')).toMatch(
      /^## knowledge\nskill s-0: k+\n[\s\S]*… \[\d+ more lines, /,
    );
    // Большой: знания — одной меткой, требования — короче тексты, но все id, вердикты и заметка.
    const big = buildBrief(
      [part('step', 's'.repeat(1990)), knowledge, req, part('findings', 'f'.repeat(2950))],
      'fix',
    );
    expect(big.bytes).toBeLessThanOrEqual(KIND_TOTAL.fix!);
    expect(blockOf(big, 'knowledge')).toBe('## knowledge\n… [6 lines cut]');
    const shrunk = blockOf(big, 'requirements');
    expect(bytes(shrunk)).toBeLessThan(bytes(`## requirements\n${req.text}`));
    for (const [i, id] of IDS.entries())
      expect(shrunk).toContain(`- R${i + 1} id ${id} [open]: point`);
    expect(shrunk).toMatch(/\(requirement texts cut to fit the brief budget: 9 of 9 shortened\)\n/);
    expect(shrunk.endsWith(CLAIM)).toBe(true);
  });

  it('plan total: a full fusion part stays outside it; requirement ids that no longer fit are named, the fusion bytes not in the count', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      name: `unit-${i}`,
      ownedPaths: Array.from({ length: 12 }, (_, k) => `src/m${i}/f${k}.ts`),
    }));
    const fusion = fusionPart({
      candidates: [
        { label: 'C1', adapter: 'codex', routeId: 'cli-login:codex', model: null, units: many },
        { label: 'C2', adapter: 'codex', routeId: 'cli-login:codex', model: null, units: many },
        { label: 'C3', adapter: 'codex', routeId: 'cli-login:codex', model: null, units: many },
      ],
      failed: [],
    })!;
    // Части без уступки почти заполняют итог плана (12k): требованиям остаётся меньше голых id.
    const fixed = (id: BriefPart['id'], n: number) => part(id, 'x'.repeat(n));
    const parts = [
      fixed('task', 990),
      fixed('step', 1990),
      fixed('recon-map', 2990),
      fixed('plan-handoff', 1990),
      fixed('ownership', 1990),
      fixed('checks', 990),
      fixed('profile', 990),
      requirements(),
      fusion,
    ];
    let err: unknown;
    try {
      buildBrief(parts, 'plan');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BriefOverBudget);
    const total = (err as BriefOverBudget).breaches.find((b) => b.bin === 'total')!;
    expect(total.detail).toMatch(/^9 requirement ids alone take \d+ bytes; no id is hidden$/);
    // Чужие планы не в итоге: остаток — части плана и требования, без ≈9 КБ кандидатов.
    expect(total.bytes).toBeLessThan(KIND_TOTAL.plan! + BIN_BUDGET.requirements);
  });

  it('a secret masked only in the cut tail is not counted as shown', () => {
    const secret = 'hunter2-pass-0001';
    const text = [
      HOOK_HEAD,
      ...Array.from({ length: 20 }, (_, i) => `- hook-${i}: ${secret} ${'r'.repeat(80)}`),
    ].join('\n');
    const brief = buildBrief([part('findings', 'f'.repeat(2500)), part('handoff', text)], 'fix', [
      secret,
    ]);
    const handoff = brief.placed.find((p) => p.id === 'handoff')!;
    const block = blockOf(brief, 'handoff');
    const shown = block.split(SECRET_MASK).length - 1;
    expect(block).not.toContain(secret);
    expect(block).toMatch(/… \[\d+ more lines, /);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(20);
    expect(handoff.masked).toBe(shown);
    expect(brief.masked).toBe(shown);
  });
});
