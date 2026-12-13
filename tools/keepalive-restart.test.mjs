import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  beginLaunch,
  dropStaleListener,
  isOwnLeftover,
  ownTreeOf,
  recordOnAnswer,
  restartHalf,
  shouldStartTick,
  stopUnitAsync,
  stopUnitSync,
} from './keepalive-restart.mjs';

// Время создания в тиках FILETIME (100 нс): секунда = 10_000_000n.
const SEC = 10_000_000n;
const T0 = 130_000_000_000_000_000n;
const row = (pid, ppid, sec) => ({ pid, ppid, created: T0 + BigInt(sec) * SEC });

// Дерево запуска сторожа: 100 (cmd) → 101 (pnpm) → 102 (vite) → 103 (esbuild).
const OWN = [row(100, 1, 0), row(101, 100, 1), row(102, 101, 2), row(103, 102, 3)];

describe('ownTreeOf', () => {
  it('записывает всё дерево запуска с временем создания', () => {
    const known = ownTreeOf(OWN, 100);
    assert.deepEqual([...known.keys()].sort(), [100, 101, 102, 103]);
    assert.equal(known.get(102), T0 + 2n * SEC);
  });

  it('нет корня в снимке — пусто', () => {
    assert.equal(ownTreeOf(OWN, 999).size, 0);
  });
});

describe('isOwnLeftover (F-128)', () => {
  const known = ownTreeOf(OWN, 100);

  it('внук записанного запуска при вышедшей обёртке — остаток', () => {
    // 100, 101 вышли; vite 102 и esbuild 103 живы и держат порт.
    const table = [row(102, 101, 2), row(103, 102, 3)];
    assert.equal(isOwnLeftover(table, known, 102), true);
    assert.equal(isOwnLeftover(table, known, 103), true);
  });

  it('слушатель, поднятый человеком раньше запуска, — не остаток', () => {
    const table = [row(500, 1, -3600), ...OWN];
    assert.equal(isOwnLeftover(table, known, 500), false);
  });

  it('чужой слушатель с номером из записи, но другим временем создания — не остаток', () => {
    // Номер 102 занял новый процесс спустя часы после записи.
    const table = [row(102, 7, 7200)];
    assert.equal(isOwnLeftover(table, known, 102), false);
  });

  it('чужой процесс, не связанный с деревом, — не остаток', () => {
    const table = [...OWN, row(600, 1, 5)];
    assert.equal(isOwnLeftover(table, known, 600), false);
  });

  it('записи нет (взятая под наблюдение половина) — ничего не остаток', () => {
    assert.equal(isOwnLeftover(OWN, new Map(), 102), false);
    assert.equal(isOwnLeftover(OWN, undefined, 102), false);
  });

  it('снимка нет — не остаток: доказать нечем', () => {
    assert.equal(isOwnLeftover(undefined, known, 102), false);
  });
});

/** Подставные зависимости: порядок вызовов и время пишутся в `calls`. */
function depsOf(clock, calls) {
  const mark =
    (name) =>
    (...args) =>
      calls.push([name, ...args.map((a) => a?.id ?? a)]);
  return {
    now: () => clock.t,
    log: () => {},
    listenerPid: (port) => (calls.push(['listenerPid', port]), 4242),
    recordTree: mark('recordTree'),
    stop: mark('stop'),
    dropAdopted: mark('dropAdopted'),
    dropStaleListener: mark('dropStaleListener'),
    start: mark('start'),
    backoffMin: 15_000,
    backoffMax: 300_000,
  };
}

describe('restartHalf', () => {
  it('F-447: обёртка уже вышла (child пуст), но запуск записан — остаток добивается', async () => {
    const calls = [];
    const unit = { id: 'api', port: 5178, child: null, known: new Map([[101, T0]]) };
    const done = await restartHalf(unit, depsOf({ t: 1000 }, calls));
    assert.equal(done, true);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['listenerPid', 'recordTree', 'stop', 'dropAdopted', 'dropStaleListener', 'start'],
    );
  });

  it('взятая под наблюдение половина (записи нет) — чужой слушатель не трогается', async () => {
    const calls = [];
    const unit = { id: 'web', port: 8888, child: null, adoptedPid: 77 };
    await restartHalf(unit, depsOf({ t: 1000 }, calls));
    assert.equal(
      calls.some((c) => c[0] === 'dropStaleListener'),
      false,
    );
    assert.equal(
      calls.some((c) => c[0] === 'dropAdopted'),
      true,
    );
  });

  it('F-446: пока не прошла пауза после прошлого перезапуска, ничего не делает', async () => {
    const calls = [];
    const clock = { t: 1000 };
    const unit = { id: 'api', port: 5178, known: new Map([[1, T0]]) };
    assert.equal(await restartHalf(unit, depsOf(clock, calls)), true);
    assert.equal(unit.nextStartAt, 1000 + 15_000);
    assert.equal(unit.backoffMs, 30_000);
    calls.length = 0;
    clock.t = 1000 + 14_999;
    assert.equal(await restartHalf(unit, depsOf(clock, calls)), false);
    assert.deepEqual(calls, []);
    clock.t = 1000 + 15_000;
    assert.equal(await restartHalf(unit, depsOf(clock, calls)), true);
    assert.equal(unit.backoffMs, 60_000);
  });

  it('пауза растёт вдвое, но не выше потолка', async () => {
    const calls = [];
    const unit = { id: 'api', port: 5178, backoffMs: 250_000 };
    await restartHalf(unit, depsOf({ t: 5 }, calls));
    assert.equal(unit.backoffMs, 300_000);
  });

  // F-160/F-367: снятие и добивание ждут снимков процессов до 75 с каждое. Они асинхронны: пока
  // сторож ждёт, его таймеры идут, а замена стартует только после того, как всё снято.
  it('F-160: долгое снятие не глушит цикл событий, а запуск замены идёт после него', async () => {
    const calls = [];
    // Таймер сторожа в 20 мс: отметка, что он сработал, пока шло каждое из ожиданий.
    let fired = false;
    const timer = setTimeout(() => (fired = true), 20);
    const firedDuring = [];
    const slow = (name, ms) => async () => {
      await new Promise((done) => setTimeout(done, ms));
      firedDuring.push(fired);
      calls.push([name]);
    };
    const deps = {
      ...depsOf({ t: 1000 }, calls),
      recordTree: slow('recordTree', 100),
      stop: slow('stop', 150),
      dropStaleListener: slow('dropStaleListener', 150),
    };
    const unit = { id: 'api', port: 5178, child: null, known: new Map([[101, T0]]) };
    const done = await restartHalf(unit, deps);
    clearTimeout(timer);
    assert.equal(done, true);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['listenerPid', 'recordTree', 'stop', 'dropAdopted', 'dropStaleListener', 'start'],
    );
    // Счёт тиков по настенным часам зависел от нагрузки (F-433, F-434): таймер в 20 мс срабатывает
    // раньше любого из ожиданий в 100–150 мс при любой загрузке — таймеры идут по сроку. Глухой цикл
    // событий не дал бы ему сработать до конца первого же ожидания.
    assert.ok(firedDuring.length > 0 && firedDuring.every(Boolean), `вехи: ${firedDuring}`);
  });
});

describe('restartHalf — часы (F-157)', () => {
  it('часы откатились на час: пауза перезапуска не блокирует мёртвую половину', async () => {
    const calls = [];
    const clock = { t: 10_000_000 };
    const unit = { id: 'api', port: 5178, known: new Map([[1, T0]]) };
    assert.equal(await restartHalf(unit, depsOf(clock, calls)), true);
    // Через минуту часы переведены на час назад: пауза ушла в будущее на ~59 минут.
    clock.t = 10_000_000 + 60_000 - 3_600_000;
    assert.equal(await restartHalf(unit, depsOf(clock, calls)), true);
  });

  it('настоящая пауза в пределах потолка по-прежнему держит', async () => {
    const calls = [];
    const clock = { t: 1000 };
    const unit = { id: 'api', port: 5178, backoffMs: 300_000 };
    assert.equal(await restartHalf(unit, depsOf(clock, calls)), true);
    clock.t = 1000 + 299_999;
    assert.equal(await restartHalf(unit, depsOf(clock, calls)), false);
  });
});

describe('beginLaunch', () => {
  it('новый запуск сбрасывает запись прежнего дерева и счётчики', () => {
    const unit = {
      known: new Map([[1, T0]]),
      failures: 3,
      answered: true,
      stderrLines: 9,
      startedAt: 1,
    };
    beginLaunch(unit, 777);
    assert.equal(unit.known.size, 0);
    assert.deepEqual(
      [unit.startedAt, unit.failures, unit.answered, unit.stderrLines],
      [777, 0, false, 0],
    );
  });
});

describe('recordOnAnswer (F-158)', () => {
  it('снимок первого ответа не пришёл — следующий здоровый опрос пишет снова, пока запись пуста', async () => {
    const unit = { id: 'api', child: { pid: 1 }, answered: false, known: new Map() };
    let attempts = 0;
    const recordTree = async (u) => {
      attempts += 1;
      // Первый снимок «не пришёл» (холодная загрузка): запись остаётся пустой.
      if (attempts >= 2) u.known.set(102, T0);
    };
    await recordOnAnswer(unit, recordTree);
    assert.equal(unit.answered, true);
    assert.equal(unit.known.size, 0);
    await recordOnAnswer(unit, recordTree);
    assert.equal(unit.known.size, 1);
    await recordOnAnswer(unit, recordTree);
    assert.equal(attempts, 2, 'запись есть — снимок больше не заказывается');
  });

  it('обёртки нет (взятый под наблюдение стенд) — снимок не заказывается', async () => {
    const unit = { id: 'web', child: null, answered: false };
    let attempts = 0;
    await recordOnAnswer(unit, async () => (attempts += 1));
    assert.equal(attempts, 0);
    assert.equal(unit.answered, true);
  });
});

describe('stopUnitAsync / stopUnitSync (F-105)', () => {
  it('выход посреди асинхронного снятия снимает и тот процесс, что снимается', async () => {
    const child = { pid: 5 };
    const unit = { child };
    let release;
    const gate = new Promise((done) => (release = done));
    const syncKilled = [];
    const pending = stopUnitAsync(unit, async () => gate, { patient: true });
    // Снятие началось: ссылка обнулена, но процесс ещё виден выходу.
    assert.equal(unit.child, null);
    assert.equal(unit.stopping, child);
    stopUnitSync(unit, (c) => syncKilled.push(c), {});
    assert.deepEqual(syncKilled, [child]);
    release();
    await pending;
    assert.equal(unit.stopping, null);
  });

  it('снятие закончилось — выход ничего не снимает повторно; без процесса — ничего', async () => {
    const unit = { child: { pid: 6 } };
    await stopUnitAsync(unit, async () => {}, {});
    const syncKilled = [];
    stopUnitSync(unit, (c) => syncKilled.push(c), {});
    assert.deepEqual(syncKilled, []);
    await stopUnitAsync({ child: null }, async () => assert.fail('нечего снимать'), {});
  });

  it('снятие, упавшее с ошибкой, тоже убирает отметку', async () => {
    const unit = { child: { pid: 7 } };
    await assert.rejects(
      stopUnitAsync(
        unit,
        async () => {
          throw new Error('boom');
        },
        {},
      ),
    );
    assert.equal(unit.stopping, null);
  });
});

describe('dropStaleListener (F-106, F-128, F-435)', () => {
  const KNOWN = ownTreeOf(OWN, 100);
  /** Зависимости: слушатель порта, живость, снимок; журнал и снятия пишутся. */
  function dropDeps({
    listener = 102,
    table = [row(102, 101, 2), row(103, 102, 3)],
    alive = true,
  } = {}) {
    const lines = [];
    const killed = [];
    return {
      lines,
      killed,
      deps: {
        listenerPid: () => listener,
        pidAlive: () => alive,
        readTable: async () => table,
        log: (line) => lines.push(line),
        killTree: async (pid, at) => killed.push([pid, at]),
        wallNow: () => 5555,
        selfPid: 1,
      },
    };
  }

  it('остаток прежнего запуска снимается, и снятию называется момент сверки', async () => {
    const { deps, killed } = dropDeps();
    await dropStaleListener({ id: 'api', port: 5178, known: KNOWN }, deps);
    assert.deepEqual(killed, [[102, 5555]]);
  });

  it('чужой слушатель (поднят человеком) не снимается', async () => {
    const { deps, killed, lines } = dropDeps({
      listener: 500,
      table: [row(500, 1, -3600), ...OWN],
    });
    await dropStaleListener({ id: 'api', port: 5178, known: KNOWN }, deps);
    assert.deepEqual(killed, []);
    assert.match(lines.join('\n'), /чужой процесс/);
  });

  it('снимка нет — не снимается ничего', async () => {
    const { deps, killed, lines } = dropDeps({ table: null });
    await dropStaleListener({ id: 'api', port: 5178, known: KNOWN }, deps);
    assert.deepEqual(killed, []);
    assert.match(lines.join('\n'), /снимок процессов не получен/);
  });

  it('записи прежнего запуска нет — слушатель не остаток', async () => {
    const { deps, killed } = dropDeps();
    await dropStaleListener({ id: 'api', port: 5178, known: new Map() }, deps);
    assert.deepEqual(killed, []);
  });

  it('порт свободен, слушатель — сам сторож или мёртвый номер: ничего', async () => {
    for (const variant of [{ listener: 0 }, { listener: 1 }, { alive: false }]) {
      const { deps, killed, lines } = dropDeps(variant);
      await dropStaleListener({ id: 'api', port: 5178, known: KNOWN }, deps);
      assert.deepEqual(killed, []);
      assert.deepEqual(lines, []);
    }
  });
});

describe('shouldStartTick (F-436)', () => {
  it('опрос не идёт — можно; идёт недавно — нельзя; завис дольше предела — можно', () => {
    assert.equal(shouldStartTick(undefined, 1000, 600), true);
    assert.equal(shouldStartTick(1000, 1500, 600), false);
    assert.equal(shouldStartTick(1000, 1600, 600), false);
    assert.equal(shouldStartTick(1000, 1601, 600), true);
  });
});
