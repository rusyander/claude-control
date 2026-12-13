import { describe, expect, it } from 'vitest';
import { legacyMaskStand, overLimitAndAnswer } from './__fixtures__/token-ask.ts';

/**
 * Цикл задачи отдаёт ход событиям между решениями (ts-s-01, 23.11): повтор продления без конца шёл только
 * микрозадачами — запись решения, исполнение, следующий круг — и ни разу не отдавал цикл событий.
 * 35 минут стояли проверки и запуски сессий соседних задач ядра, таймеры не срабатывали. Прежний журнал
 * (настоящая маска без полей-ключей) воспроизводит такой повтор; потолок решений стенда его обрывает.
 */

const CAP = 30;

describe('conductor loop fairness: one task never holds the event loop', () => {
  it('every repeated decision lets a setImmediate tick and a zero timer run in between', async () => {
    const s = await legacyMaskStand(CAP);
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      if (!running) return;
      ticks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    const atDecision: number[] = [];
    let armed = false;
    let timerAt: number | null = null;
    s.task.subscribe((line) => {
      if (!armed || line.kind !== 'decision') return;
      const data = line.data as { class?: string; output?: { kind?: string } };
      if (data.class === 'next' && data.output?.kind === 'extend-tokens') atDecision.push(ticks);
    });

    const { stepId } = await overLimitAndAnswer(s, () => {
      armed = true;
      setTimeout(() => {
        timerAt = atDecision.length;
      }, 0);
    });
    expect(stepId).toBeTruthy();
    // Цикл либо упёрся в потолок стенда (повтор), либо остановился сам (защита от повтора): ждём конца.
    await s.until(() => timerAt !== null && atDecision.length >= 2, 4_000);
    running = false;

    expect(atDecision.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < atDecision.length; i += 1) {
      expect(atDecision[i], `ticks before decision ${i + 1}`).toBeGreaterThan(atDecision[i - 1]!);
    }
    // Таймер на ноль сработал, пока цикл ещё решал, а не после снятия на потолке стенда.
    expect(timerAt).toBeLessThan(CAP);
    await s.stop();
  });
});
