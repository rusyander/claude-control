import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { routeLines } from '../model/routeLines';

/**
 * Выбор класса своей модели (этап 18, §5): выбор в списке доходит до записи настройки — маршрут,
 * модель и класс, а «не задан» шлёт `null` (снятие записи). Хуки записи и перевода подменены:
 * проверяется то, что делает сам компонент, — что он отдаёт записи по выбору человека.
 */

const mutate = vi.fn();
let saved: { isSuccess: boolean; data?: unknown } = { isSuccess: false };
vi.mock('../api/modelClassApi', () => ({
  useSaveModelClass: () => ({ mutate, isPending: false, isError: false, error: null, ...saved }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const { ModelClasses } = await import('./ModelClasses');

const CONFIG: ConfigView = {
  doc: {
    routes: {
      localOwn: { server: { command: 'srv' }, models: [{ id: 'large', path: 'b', sizeBytes: 2 }] },
    },
  },
  digest: 'd'.repeat(64),
  drift: null,
  issues: [],
};

const [line] = routeLines([
  {
    id: 'local:own',
    kind: 'local',
    credential: null,
    price: null,
    limit: null,
    exhausted: false,
    caps: {
      dialects: [],
      tools: true,
      images: false,
      streaming: true,
      maskable: false,
      offline: false,
      binding: { via: 'endpoint' },
      limitsToTell: false,
    },
    models: [{ id: 'large', capability: { class: 'standard', source: 'you', why: [] } }],
  },
]);

function pickerOf(config: ConfigView | undefined) {
  const found: { onChange?: (v: string) => void; disabled?: boolean }[] = [];
  const walk = (node: React.ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if (typeof node.props.onChange === 'function') found.push(node.props as never);
    walk(node.props.children as React.ReactNode);
  };
  walk(ModelClasses({ line: line!, config }));
  return found[0];
}

describe('model class picker: the choice reaches the save', () => {
  beforeEach(() => mutate.mockClear());

  it('a class chosen in the list is written for that route and model', () => {
    pickerOf(CONFIG)?.onChange?.('strong');
    expect(mutate).toHaveBeenCalledWith({
      view: CONFIG,
      routeId: 'local:own',
      modelId: 'large',
      cls: 'strong',
    });
  });

  it('«not set» writes null, which removes the record', () => {
    pickerOf(CONFIG)?.onChange?.('');
    expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'large', cls: null }));
  });

  it('before the settings arrive there is no picker and nothing is written', () => {
    expect(pickerOf(undefined)).toBeUndefined();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('F-126: a write that widened the settings names the widening on the screen', () => {
    const detail = 'local:own/large class light -> frontier';
    saved = {
      isSuccess: true,
      data: { replayed: false, warnings: [{ section: 'routes', detail }] },
    };
    try {
      const out = renderToStaticMarkup(<ModelClasses line={line!} config={CONFIG} />);
      expect(out).toContain('data-config-widened="routes"');
      expect(out).toContain('coreLaunch.lead.widened');
      saved = { isSuccess: true, data: { replayed: false, warnings: [] } };
      expect(renderToStaticMarkup(<ModelClasses line={line!} config={CONFIG} />)).not.toContain(
        'data-config-widened',
      );
    } finally {
      saved = { isSuccess: false };
    }
  });

  it('F-383: two identical warnings from the core are two lines and no duplicate-key warning', () => {
    const same = { section: 'routes', detail: 'local:own/large class light -> frontier' };
    saved = { isSuccess: true, data: { replayed: false, warnings: [same, same] } };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const out = renderToStaticMarkup(<ModelClasses line={line!} config={CONFIG} />);
      expect(out.match(/data-config-widened="routes"/g)).toHaveLength(2);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      saved = { isSuccess: false };
    }
  });
});
