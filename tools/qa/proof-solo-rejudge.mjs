#!/usr/bin/env node
/**
 * Повторный суд пунктов `solo:` готовых настоящих прогонов P7 — когда ошибся судья, а не прогон:
 *   node tools/qa/proof-solo-rejudge.mjs --reason "<почему>" <каталог прогона>…
 * Каждый каталог судится по своему журналу и сеансам (`rejudgeSolo`), прежние пункты остаются в
 * `solo.rejudged`. Код выхода 1 — хоть один прогон и после пересуда красный или не пересуждён.
 */
import { rejudgeSolo, soloOk } from './proof/solo.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--reason');
const reason = at >= 0 ? args[at + 1] : '';
const dirs = args.filter((_, i) => i !== at && i !== at + 1);
if (!reason || dirs.length === 0) {
  console.log('Нужно: --reason "<почему>" <каталог прогона>…');
  process.exit(2);
}
let code = 0;
for (const dir of dirs) {
  try {
    const block = await rejudgeSolo(dir, { reason });
    const ok = soloOk(block.checks);
    if (!ok) code = 1;
    console.log(`${ok ? '✓' : '✗'} ${dir}`);
    for (const c of block.checks)
      console.log(
        `  solo: ${c.ok === null ? '○' : c.ok ? '✓' : '✗'} ${c.what}${c.detail ? ` — ${c.detail}` : ''}`,
      );
  } catch (error) {
    code = 1;
    console.log(`✗ ${dir}: ${error?.message ?? error}`);
  }
}
process.exit(code);
