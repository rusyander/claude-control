import { describe, it, expect } from 'vitest';
import type { ModelInfo } from '@agentdeck/contracts';
import type { PlatformModelChoice } from '@agentdeck/contracts/platform-models';
import { modelLabel, MODEL_OPTIONS, EFFORT_LEVELS } from './index';
import { modelSelectOptions } from './modelSelectOptions';
import { platformRunChoice } from './platformRunChoice';
import { withCurrentValue } from './withCurrentValue';
import { platformModelCaption } from './platformModelCaption';
import { platformBypassCaption } from './platformBypassCaption';
import { platformLayersCaption } from './platformLayersCaption';

/**
 * Константы и подпись выбора модели/глубины продумывания. Мелочь, но подпись
 * рисуется в шапке чата, а пустое значение («по умолчанию») не должно
 * превращаться в «U» или падать.
 */
describe('modelLabel', () => {
  it('делает первую букву заглавной', () => {
    expect(modelLabel('opus')).toBe('Opus');
    expect(modelLabel('sonnet')).toBe('Sonnet');
    expect(modelLabel('haiku')).toBe('Haiku');
  });

  it('пустая строка (по умолчанию) остаётся пустой', () => {
    expect(modelLabel('')).toBe('');
  });
});

describe('список выбора модели', () => {
  const model = (id: string, name: string): ModelInfo => ({
    id,
    name,
    family: 'claude-opus',
    vendor: 'anthropic',
  });

  const options = (models: ModelInfo[]): Array<{ value: string; label: string }> =>
    modelSelectOptions(models, MODEL_OPTIONS, (value) => value || 'как выберет CLI');

  it('алиасы идут первыми, конкретные модели — следом и подписаны id', () => {
    const result = options([model('claude-opus-5-5', 'Claude Opus 5.5')]);

    expect(result.slice(0, 3)).toEqual([
      { value: '', label: 'как выберет CLI' },
      { value: 'fable', label: 'fable' },
      { value: 'opus', label: 'opus' },
    ]);
    expect(result.at(-1)).toEqual({
      value: 'claude-opus-5-5',
      label: 'Claude Opus 5.5 · claude-opus-5-5',
    });
  });

  it('пропавшая у контура модель в выбор не попадает', () => {
    // В карточке каталога она остаётся объяснением («была, больше нет») и
    // кнопки «сделать по умолчанию» не имеет. Выбор дефолта пишет ровно ту же
    // настройку — запрет, который держится в одном из двух мест, не запрет.
    const result = options([
      model('claude-opus-5-5', 'Claude Opus 5.5'),
      { ...model('ru-embed', 'ru-embed'), retired: true, lastSeenAt: '2026-09-01' },
    ]);

    expect(result.some((option) => option.value === 'ru-embed')).toBe(false);
  });

  it('уже выбранная пропавшая модель из поля не исчезает', () => {
    // Иначе поле покажет чужое значение вместо того, что реально в настройках.
    const shown = withCurrentValue(
      options([{ ...model('ru-embed', 'ru-embed'), retired: true }]),
      'ru-embed',
    );

    expect(shown.at(-1)).toEqual({ value: 'ru-embed', label: 'ru-embed' });
  });

  it('модель, совпавшая с алиасом, не задваивается', () => {
    const result = options([model('opus', 'Opus')]);

    expect(result.filter((option) => option.value === 'opus')).toHaveLength(1);
  });

  it('выбранная модель остаётся в списке, даже когда каталог не скачался', () => {
    const withPinned = withCurrentValue(options([]), 'claude-opus-5-5');

    expect(withPinned.at(-1)).toEqual({ value: 'claude-opus-5-5', label: 'claude-opus-5-5' });
    // Уже присутствующее значение не дублируется, пустое не добавляется.
    expect(withCurrentValue(options([]), 'opus')).toHaveLength(MODEL_OPTIONS.length);
    expect(withCurrentValue(options([]), '')).toHaveLength(MODEL_OPTIONS.length);
  });
});

/**
 * В выборе — только самая свежая модель каждого семейства (владелец, 15.11.2026:
 * старые версии нигде не предлагаются). Каталог сервера остаётся полным: по
 * старым записям работают автозамена дефолта и цены.
 */
describe('список выбора: только свежая модель семейства', () => {
  const dated = (id: string, family: string, releaseDate?: string): ModelInfo => ({
    id,
    name: id,
    family,
    vendor: 'anthropic',
    ...(releaseDate ? { releaseDate } : {}),
  });
  const catalog = [
    dated('claude-opus-4-8', 'claude-opus', '2026-03-10'),
    dated('claude-opus-5-5', 'claude-opus', '2026-10-21'),
    dated('claude-opus-5', 'claude-opus', '2026-06'),
    dated('claude-sonnet-5-5', 'claude-sonnet', '2026-10-21'),
    dated('claude-sonnet-5', 'claude-sonnet', '2026-07-01'),
  ];
  const values = (models: ModelInfo[], selected?: string): string[] =>
    modelSelectOptions(models, [], (value) => value, selected).map((option) => option.value);

  it('из семейства остаётся самая свежая по дате выхода, порядок каталога сохраняется', () => {
    expect(values(catalog)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
  });

  it('уже выбранная старая модель остаётся в списке со своей подписью из каталога', () => {
    const result = modelSelectOptions(catalog, [], (value) => value, 'claude-opus-4-8');

    expect(result.map((option) => option.value)).toEqual([
      'claude-opus-4-8',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    expect(result[0]).toEqual({
      value: 'claude-opus-4-8',
      label: 'claude-opus-4-8 · claude-opus-4-8',
    });
  });

  it('пропавшая у контура свежая модель место в семействе не занимает', () => {
    const result = values([
      dated('claude-opus-5', 'claude-opus', '2026-06-01'),
      { ...dated('claude-opus-5-5', 'claude-opus', '2026-10-21'), retired: true },
    ]);

    expect(result).toEqual(['claude-opus-5']);
  });

  it('модели без семейства (контур) и без даты не схлопываются', () => {
    const result = values([
      dated('qwen2.5:7b', ''),
      dated('qwen2.5:14b', ''),
      dated('gpt-6-luna', 'gpt-luna'),
      dated('gpt-6-luna-mini', 'gpt-luna'),
    ]);

    expect(result).toEqual(['qwen2.5:7b', 'qwen2.5:14b', 'gpt-6-luna', 'gpt-6-luna-mini']);
  });
});

describe('константы выбора', () => {
  it('первый вариант модели — пустой (как выберет Claude)', () => {
    expect(MODEL_OPTIONS[0]).toBe('');
    expect(MODEL_OPTIONS).toContain('opus');
    // Верхняя ступень лестницы: без неё потолок на неё не поставить иначе как
    // конкретным id из каталога.
    expect(MODEL_OPTIONS).toContain('fable');
  });

  it('первый уровень effort — пустой (по умолчанию)', () => {
    expect(EFFORT_LEVELS[0]).toBe('');
    expect(EFFORT_LEVELS).toContain('max');
  });
});

/**
 * Чем прогон пойдёт через контур. Ревью Т13 нашло здесь разрыв: шапка
 * спрашивала маршрут одним оверрайдом чата, а прогон уходил с
 * `оверрайд || дефолт настроек`, — при пустом выборе badge называл модель
 * контура по умолчанию, пока уезжала модель из настроек.
 */
describe('модель прогона через контур', () => {
  const rules = {
    model: 'qwen2.5:7b',
    source: 'default' as const,
    map: {},
    catalog: ['qwen2.5:7b', 'qwen2.5:14b'],
  };

  it('пустой выбор чата спрашивает маршрут моделью из настроек, а не пустотой', () => {
    expect(platformRunChoice(rules, '', 'qwen2.5:14b')).toEqual({
      model: 'qwen2.5:14b',
      asked: 'qwen2.5:14b',
      source: 'asked',
      replaced: false,
    });
  });

  it('подмена дефолта настроек названа, а не проглочена', () => {
    expect(platformRunChoice(rules, '', 'sonnet')).toMatchObject({
      model: 'qwen2.5:7b',
      asked: 'sonnet',
      replaced: true,
    });
  });

  it('выбор чата сильнее настроек', () => {
    expect(platformRunChoice(rules, 'qwen2.5:7b', 'qwen2.5:14b')).toMatchObject({
      model: 'qwen2.5:7b',
      source: 'asked',
    });
  });

  it('ни выбора, ни настроек — модель контура, подмены нет', () => {
    expect(platformRunChoice(rules, '')).toMatchObject({
      model: 'qwen2.5:7b',
      asked: '',
      replaced: false,
    });
  });
});

/**
 * Подпись «чем прогон пойдёт через контур» — одна на обе шапки. Ревью Т6 нашло
 * здесь разрыв: подпись выбиралась по одному признаку `replaced`, и контур без
 * модели объявлял подмену, которой не происходит, с прочерком вместо имени.
 */
describe('подпись модели через контур', () => {
  const choice = (over: Partial<PlatformModelChoice>): PlatformModelChoice => ({
    model: 'company-mid',
    asked: '',
    source: 'default',
    replaced: false,
    ...over,
  });

  it('обычный случай — просто называет модель, без тревоги', () => {
    expect(platformModelCaption('Company · dev', choice({}))).toEqual({
      key: 'chat.platformModel',
      params: { title: 'Company · dev', asked: '', model: 'company-mid' },
      warn: false,
    });
  });

  it('подмена названа и подсвечена', () => {
    const caption = platformModelCaption(
      'Company · dev',
      choice({ asked: 'sonnet', replaced: true }),
    );
    expect(caption).toMatchObject({ key: 'chat.platformModelReplaced', warn: true });
  });

  it('перевод строкой карты — не подмена: назван переводом, без тревоги', () => {
    const mapped = choice({ model: 'qwen-mid', asked: 'sonnet', source: 'mapped', replaced: true });
    expect(platformModelCaption('Company · dev', mapped)).toEqual({
      key: 'chat.platformModelMapped',
      params: { title: 'Company · dev', asked: 'sonnet', model: 'qwen-mid' },
      warn: false,
    });
    expect(platformModelCaption('Локальная модель', mapped, true)).toMatchObject({
      key: 'chat.localRoute.model',
      warn: false,
    });
  });

  it('на локальной модели замена имени Claude — не предупреждение: подпись называет модель', () => {
    const caption = platformModelCaption(
      'Локальная модель',
      choice({ asked: 'claude-opus-5-5', replaced: true }),
      true,
    );
    expect(caption).toMatchObject({ key: 'chat.localRoute.model', warn: false });
  });

  it('у контура нет модели — своя строка, а не подмена с прочерком', () => {
    const caption = platformModelCaption(
      'Company · dev',
      choice({ model: 'sonnet', asked: 'sonnet', source: 'none' }),
    );
    expect(caption).toMatchObject({ key: 'chat.platformModelUnset', warn: true });
  });
});

/**
 * Подпись о снятых слоях (Т8). Считает их сервер — здесь проверяется выбор
 * слов: молчание там, где сказать нечего, и отдельная строка на «не едет
 * ничего», потому что перечислять все четыре слоя человеку незачем.
 */
describe('подпись о наших слоях', () => {
  it('ничего не снято — шапка молчит', () => {
    expect(platformLayersCaption({ args: [], systemPrompt: true, dropped: [] })).toBeUndefined();
  });

  it('прогон ведёт не Claude — поля нет вовсе, и подписи тоже', () => {
    expect(platformLayersCaption(undefined)).toBeUndefined();
  });

  it('снятое называется поимённо', () => {
    expect(
      platformLayersCaption({
        args: ['--disable-slash-commands'],
        systemPrompt: true,
        dropped: ['skills'],
      }),
    ).toEqual({ key: 'chat.platformLayers', dropped: ['skills'], picked: [] });
  });

  // L4: MCP, взятые человеком в локальный прогон, называются только когда слой «MCP» снят —
  // иначе серверы и так едут все, и подпись говорила бы о выборе, которого нет.
  it('взятые MCP-серверы называются, пока слой «MCP» снят', () => {
    const layers = { args: ['--strict-mcp-config'], systemPrompt: true, dropped: ['mcp' as const] };
    expect(platformLayersCaption(layers, { picked: ['gitlab'] })).toMatchObject({
      dropped: ['mcp'],
      picked: ['gitlab'],
    });
    expect(platformLayersCaption(layers, undefined)).toMatchObject({ picked: [] });
    const skills = {
      args: ['--disable-slash-commands'],
      systemPrompt: true,
      dropped: ['skills' as const],
    };
    expect(platformLayersCaption(skills, { picked: ['gitlab'] })).toMatchObject({ picked: [] });
  });

  it('снято всё — своя строка, а не перечисление из пяти', () => {
    expect(
      platformLayersCaption({
        args: ['--setting-sources', 'project,local'],
        systemPrompt: false,
        dropped: ['settings', 'skills', 'mcp', 'tools', 'systemPrompt'],
      }),
    ).toMatchObject({ key: 'chat.platformLayersAll' });
  });
});

describe('platformBypassCaption', () => {
  const RULES = { model: '', source: 'none', map: {}, catalog: [] } as const;

  it('уход мимо контура назван вместе с причиной (решение по контуру №4)', () => {
    expect(
      platformBypassCaption({
        routed: false,
        title: 'Company',
        reason: 'no_token',
        bypassed: true,
        rules: { ...RULES, catalog: [] },
        effort: true,
      }),
    ).toEqual({
      key: 'chat.platformBypassed',
      params: { title: 'Company', reason: 'no_token', setting: '' },
    });
  });

  it('уход из-за настройки CLI называет саму настройку', () => {
    expect(
      platformBypassCaption({
        routed: false,
        title: 'Company',
        reason: 'cli_config_bypass',
        setting: 'security.auth.selectedType',
        bypassed: true,
        rules: { ...RULES, catalog: [] },
        effort: true,
      }),
    ).toEqual({
      key: 'chat.platformBypassed',
      params: {
        title: 'Company',
        reason: 'cli_config_bypass',
        setting: 'security.auth.selectedType',
      },
    });
  });

  it('без признака ухода — молчит: снятая галочка и отказ обязательного не уход', () => {
    const plan = {
      routed: false,
      title: 'Company',
      rules: { ...RULES, catalog: [] },
      effort: true,
    };
    expect(platformBypassCaption({ ...plan, reason: 'consumer_off' })).toBeUndefined();
    expect(
      platformBypassCaption({ ...plan, reason: 'gateway_down', refused: true }),
    ).toBeUndefined();
    expect(platformBypassCaption(undefined)).toBeUndefined();
  });
});
