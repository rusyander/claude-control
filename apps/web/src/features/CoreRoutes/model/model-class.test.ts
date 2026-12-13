import { describe, expect, it } from 'vitest';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { classEditable, withModelClass, writtenClassOf } from './modelClass';

/**
 * Класс своей модели в настройке ядра (этап 18, §5): запись только в `routes.localOwn.models[]` и
 * `routes.localUser[].capabilities`, прочее нетронуто, пустой класс снимает запись.
 */

const VIEW: ConfigView = {
  doc: {
    lead: { defaults: { profile: 'economy' } },
    routes: {
      localOwn: {
        server: { command: 'srv', extraArgs: ['-x'] },
        models: [
          { id: 'small', path: 'a.gguf', sizeBytes: 1, capability: 'light' },
          { id: 'large', path: 'b.gguf', sizeBytes: 2 },
        ],
      },
      localUser: [
        {
          id: 'lab',
          baseUrl: 'http://127.0.0.1:1',
          dialect: 'openai-chat',
          capabilities: { m1: 'standard', m2: 'light' },
        },
        { id: 'plain', baseUrl: 'http://127.0.0.1:2', dialect: 'openai-chat' },
      ],
    },
  },
  digest: 'a'.repeat(64),
  drift: null,
  issues: [],
};

describe('model class edit of the core settings', () => {
  it('sets and clears the class of an own model; other models, the server and sections stay', () => {
    const set = withModelClass(VIEW, 'local:own', 'large', 'strong');
    expect(set?.baseDigest).toBe(VIEW.digest);
    expect(set?.doc.routes?.localOwn?.models).toEqual([
      { id: 'small', path: 'a.gguf', sizeBytes: 1, capability: 'light' },
      { id: 'large', path: 'b.gguf', sizeBytes: 2, capability: 'strong' },
    ]);
    expect(set?.doc.routes?.localOwn?.server).toEqual({ command: 'srv', extraArgs: ['-x'] });
    expect(set?.doc.lead).toEqual(VIEW.doc.lead);
    const cleared = withModelClass(VIEW, 'local:own', 'small', null);
    expect(cleared?.doc.routes?.localOwn?.models[0]).toEqual({
      id: 'small',
      path: 'a.gguf',
      sizeBytes: 1,
    });
    // Документ-источник не меняется на месте.
    expect(VIEW.doc.routes?.localOwn?.models[0]?.capability).toBe('light');
  });

  it('writes a user server class per model name and drops an emptied map', () => {
    const set = withModelClass(VIEW, 'local:user:lab', 'm3', 'frontier');
    expect(set?.doc.routes?.localUser?.[0]?.capabilities).toEqual({
      m1: 'standard',
      m2: 'light',
      m3: 'frontier',
    });
    const one = withModelClass(VIEW, 'local:user:lab', 'm1', null);
    expect(one?.doc.routes?.localUser?.[0]?.capabilities).toEqual({ m2: 'light' });
    const plain = withModelClass(VIEW, 'local:user:plain', 'x', 'light');
    expect(plain?.doc.routes?.localUser?.[1]?.capabilities).toEqual({ x: 'light' });
    const emptied = withModelClass(
      {
        ...VIEW,
        doc: {
          routes: {
            localUser: [
              {
                id: 'lab',
                baseUrl: 'http://127.0.0.1:1',
                dialect: 'openai-chat',
                capabilities: { m1: 'light' },
              },
            ],
          },
        },
      },
      'local:user:lab',
      'm1',
      null,
    );
    expect(emptied?.doc.routes?.localUser?.[0]).not.toHaveProperty('capabilities');
  });

  it('refuses what the settings do not hold: unknown model, unknown server, vendor and stub routes', () => {
    expect(withModelClass(VIEW, 'local:own', 'ghost', 'light')).toBeNull();
    expect(withModelClass(VIEW, 'local:user:ghost', 'm1', 'light')).toBeNull();
    expect(withModelClass(VIEW, 'cli-login:claude', 'opus', 'light')).toBeNull();
    expect(classEditable(undefined, 'local:own', 'small')).toBe(false);
    expect(classEditable(VIEW, 'local:own', 'small')).toBe(true);
    expect(classEditable(VIEW, 'stub:x', 'small')).toBe(false);
  });

  it('reads back the written class, not a resolved one', () => {
    expect(writtenClassOf(VIEW, 'local:own', 'small')).toBe('light');
    expect(writtenClassOf(VIEW, 'local:own', 'large')).toBeNull();
    expect(writtenClassOf(VIEW, 'local:user:lab', 'm2')).toBe('light');
    expect(writtenClassOf(VIEW, 'cli-login:claude', 'opus')).toBeNull();
  });

  it('a model id that is also an Object.prototype name is not read as a written class', () => {
    expect(writtenClassOf(VIEW, 'local:user:lab', 'constructor')).toBeNull();
    expect(writtenClassOf(VIEW, 'local:user:lab', 'toString')).toBeNull();
    expect(writtenClassOf(VIEW, 'local:user:lab', 'm1')).toBe('standard');
  });

  it('a server with a written model list takes a class only for a model of that list', () => {
    const listed: ConfigView = {
      ...VIEW,
      doc: {
        ...VIEW.doc,
        routes: {
          ...VIEW.doc.routes,
          localUser: [
            { id: 'lab', baseUrl: 'http://127.0.0.1:1', dialect: 'openai-chat', models: ['m1'] },
          ],
        },
      },
    };
    expect(classEditable(listed, 'local:user:lab', 'm1')).toBe(true);
    expect(classEditable(listed, 'local:user:lab', 'gone')).toBe(false);
    expect(withModelClass(listed, 'local:user:lab', 'gone', 'light')).toBeNull();
    // Списка в настройке нет — его читает ядро, и экран правит любую вернувшуюся модель.
    expect(classEditable(VIEW, 'local:user:plain', 'any')).toBe(true);
  });

  it('F-382: a class written for a model that dropped out of the list can still be cleared from the screen', () => {
    const stale: ConfigView = {
      ...VIEW,
      doc: {
        ...VIEW.doc,
        routes: {
          ...VIEW.doc.routes,
          localUser: [
            {
              id: 'lab',
              baseUrl: 'http://127.0.0.1:1',
              dialect: 'openai-chat',
              models: ['m1'],
              capabilities: { gone: 'light' },
            },
          ],
        },
      },
    };
    expect(classEditable(stale, 'local:user:lab', 'gone')).toBe(true);
    const cleared = withModelClass(stale, 'local:user:lab', 'gone', null);
    expect(cleared?.doc.routes?.localUser?.[0]).not.toHaveProperty('capabilities');
    // Модель вне списка без записанного класса по-прежнему закрыта.
    expect(classEditable(stale, 'local:user:lab', 'other')).toBe(false);
  });
});
