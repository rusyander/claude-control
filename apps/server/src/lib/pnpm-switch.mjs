/**
 * Может ли глобальный pnpm переключиться на версию, прибитую в `packageManager`, — её читает
 * `tools/doctor.mjs` голым Node, поэтому `.mjs`.
 *
 * pnpm сам переключается на прибитую версию (`manage-package-manager-versions`), но на прибитый
 * pnpm 12 — только с 10.34.5 в ветке 10 и с 11.10.0 в ветке 11: старый ставил версию 12 без
 * исполняемого файла и падал на каждом вызове (след — битый `.tools/pnpm/12.x`). Ядро зовёт `pnpm`
 * из PATH, поэтому глобальная версия решает, работают ли установка и проверки копий.
 * Другая ветка, что переключиться может, — предупреждение: каждый вызов платит переход
 * (замер 16.11: +0,4 с).
 */

const SWITCH_FLOOR_FOR_12 = { 10: [10, 34, 5], 11: [11, 10, 0] };

function parse(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function below(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** Пин из поля `packageManager` (`pnpm@12.21.0`, возможно с `+sha…`); не pnpm — `undefined`. */
export function pnpmPinOf(packageManager) {
  const match = /^pnpm@(\d+\.\d+\.\d+)/.exec(String(packageManager ?? ''));
  return match ? match[1] : undefined;
}

export function pnpmSwitchVerdict(globalVersion, pin) {
  const install = `Выполните: npm i -g pnpm@${pin}`;
  const want = parse(pin);
  if (!want) return { status: 'ok', title: 'pnpm: версия в packageManager не прибита' };
  const have = parse(globalVersion);
  if (!have) {
    return {
      status: 'fail',
      title: 'pnpm не найден в PATH',
      detail: `Нужен pnpm ${pin} (или pnpm, который переключится на него). ${install}`,
    };
  }
  const shown = have.join('.');
  if (!below(have, want) && !below(want, have)) {
    return { status: 'ok', title: `pnpm ${shown} — ровно прибитая версия` };
  }
  const floor = SWITCH_FLOOR_FOR_12[have[0]];
  const cannot = want[0] >= 12 && have[0] < 12 && (floor === undefined || below(have, floor));
  if (cannot) {
    return {
      status: 'fail',
      title: `pnpm ${shown} не переключается на прибитый pnpm ${pin}`,
      detail: `На pnpm 12 переключаются только pnpm 10.34.5+ и 11.10.0+. ${install}`,
    };
  }
  if (have[0] !== want[0]) {
    return {
      status: 'warn',
      title: `pnpm ${shown} переключается на прибитый pnpm ${pin}`,
      detail: `Работает, но каждый вызов pnpm платит переход между версиями. Быстрее — та же версия глобально: npm i -g pnpm@${pin}`,
    };
  }
  return { status: 'ok', title: `pnpm ${shown} переключается на прибитый pnpm ${pin}` };
}
