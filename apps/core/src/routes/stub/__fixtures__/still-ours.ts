import { bindLoopback, LOOPBACK } from '../../../platform/ports.ts';
import { STUB_IDENTITY_PATH } from '../stub-config.ts';

/**
 * «Сервер закрылся — порт свободен» без ставки на то, что ОС не отдаст порт снова. Освобождённый
 * эфемерный порт ОС тут же выдаёт следующему `listen(0)` параллельного воркера, и голая привязка
 * видела бы «занят» у чужого сервера — ложный красный. Порт снова берётся — наш сервер закрыт.
 * Не берётся (EADDRINUSE) — спрашиваем держателя, КТО он: наш сервер-заглушка узнаётся по себе
 * самому — владелец (rid ресурса) на пути личности или уникальная модель в `/v1/models`. Узнался —
 * красный с тем, что ответило; чужой или молчит — порт ушёл соседу, наш сервер его отпустил.
 * Иная ошибка привязки — наверх, как и раньше (тест краснеет).
 */

/** Чем наш сервер-заглушка отличается от любого другого: владелец или модель только этого теста. */
export type StubSelf = { owner: string } | { model: string };

async function readJson(url: string): Promise<unknown> {
  try {
    const reply = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return reply.ok ? await reply.json() : undefined;
  } catch {
    return undefined;
  }
}

/** Ответ держателя порта, если это наш сервер; `undefined` — не наш (или не ответил). */
async function ourAnswer(origin: string, self: StubSelf): Promise<string | undefined> {
  if ('owner' in self) {
    const body = (await readJson(`${origin}${STUB_IDENTITY_PATH}`)) as
      | { owner?: unknown; pid?: unknown }
      | undefined;
    return body?.owner === self.owner
      ? `${STUB_IDENTITY_PATH} → owner ${self.owner}, pid ${String(body.pid)}`
      : undefined;
  }
  const body = (await readJson(`${origin}/v1/models`)) as { data?: { id?: unknown }[] } | undefined;
  return body?.data?.some((model) => model.id === self.model)
    ? `/v1/models lists ${self.model}`
    : undefined;
}

/**
 * Держит ли `port` всё ещё НАШ сервер-заглушка: строка с тем, что ответило, — держит; `undefined` —
 * порт свободен или его держит чужой. Проверка: `expect(await stillOurs(port, self)).toBeUndefined()`.
 */
export async function stillOurs(port: number, self: StubSelf): Promise<string | undefined> {
  try {
    const probe = await bindLoopback(port);
    await probe.close();
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
  }
  const answer = await ourAnswer(`http://${LOOPBACK}:${port}`, self);
  return answer ? `port ${port} still held by our stub server: ${answer}` : undefined;
}
