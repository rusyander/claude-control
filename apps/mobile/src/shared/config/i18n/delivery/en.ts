import type { deliveryRu } from './ru.ts';

/** English twin of `delivery/ru.ts`: typed against it, a missing key breaks the build. */
export const deliveryEn: typeof deliveryRu = {
  queuedUndelivered: (prompt: string) =>
    `Did not reach the panel, will be sent when it answers: ${prompt} ✕`,
  outsideNotSent:
    'The message did not reach the panel. The text is still in the field — press send again, nothing will be sent twice.',
};
