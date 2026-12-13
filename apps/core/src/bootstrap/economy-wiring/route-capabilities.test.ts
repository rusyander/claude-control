import { routesSectionSchema } from '@agentdeck/contracts/core/config';
import { describe, expect, it } from 'vitest';
import { routeCapabilitiesOf } from './route-capabilities.ts';

/**
 * Классы способности, названные конфигом маршрутов (этап 18, §3.2; F-220): своя модель, сервер
 * человека и заглушка — по трём ключам маршрута; без названных классов — пусто.
 */

const section = (raw: unknown) => routesSectionSchema.parse(raw);

describe('stage 18 routeCapabilitiesOf', () => {
  it('no section and no named class: nothing', () => {
    expect(routeCapabilitiesOf(undefined)).toEqual({});
    expect(
      routeCapabilitiesOf(
        section({
          localOwn: {
            server: { command: 'srv' },
            models: [{ id: 'm1', path: 'm1.gguf', sizeBytes: 1 }],
          },
        }),
      ),
    ).toEqual({});
  });

  it('own model, user server and stub name their classes under their route ids', () => {
    const got = routeCapabilitiesOf(
      section({
        localOwn: {
          server: { command: 'srv' },
          models: [
            { id: 'm1', path: 'm1.gguf', sizeBytes: 1, capability: 'light' },
            { id: 'm2', path: 'm2.gguf', sizeBytes: 1 },
          ],
        },
        localUser: [
          {
            id: 'home',
            baseUrl: 'http://127.0.0.1:9000',
            dialect: 'openai-chat',
            capabilities: { big: 'frontier' },
          },
        ],
        stub: [{ name: 'fake', script: [], capabilities: { m: 'standard' } }],
      }),
    );
    expect(got).toEqual({
      'local:own': { m1: 'light' },
      'local:user:home': { big: 'frontier' },
      'stub:fake': { m: 'standard' },
    });
  });
});
