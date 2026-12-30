import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { record } from './chatAcp.ts';
import type { ChatProvider } from './chatProfile.ts';
import { deepseekHome } from './credentials.ts';
import type { Choice } from './tui/view.ts';

export interface ChatSelection {
  model?: string;
  effort?: string;
}

interface ConfigChoice {
  current?: string;
  choices: Choice[];
}

const flashModel = '["deepseek-official","deepseek-flash"]';
const legacyFlash = ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']
  .map((name) => JSON.stringify(['deepseek-official', name]));

/**
 * Harness отдаёт плоские параметры рассуждения и сгруппированные провайдером
 * модели. Для выбора сохраняем исходные значения ACP, для флагов — имена моделей.
 */
export function configChoice(config: unknown, id: string): ConfigChoice {
  const option = Array.isArray(config) ? config.map(record).find((item) => item.id === id) : undefined;
  const choices = Array.isArray(option?.options) ? option.options.map(record).flatMap((item) => (
    Array.isArray(item.options) ? item.options.map(record) : [item]
  )) : [];

  return {
    current: typeof option?.currentValue === 'string' ? option.currentValue : undefined,
    choices: choices.flatMap(({ value, name }) => typeof value === 'string'
      ? [{ value, name: typeof name === 'string' ? name : value }] : []),
  };
}

/**
 * Значение модели в ACP содержит пару провайдер/модель. Пользовательский флаг
 * также принимает привычный короткий ID без фигурных скобок и префикса.
 */
export function modelId(value: string): string {
  if (value.startsWith('[')) {
    try {
      const pair: unknown = JSON.parse(value);

      if (Array.isArray(pair) && typeof pair[1] === 'string') {
        return pair[1];
      }
    } catch {
      return value;
    }
  }

  return value;
}

/**
 * Флаг -m и команда /model принимают старые имена Flash из сохранённых команд.
 * Старый ID может остаться в меню как текущая модель сессии даже после снятия с API.
 * Заменяем только официальную пару и только при наличии актуального маршрута.
 */
export function resolveChatOption(id: string, choices: Choice[], requested: string): string | undefined {
  if (id === 'reasoning_effort' && requested === 'default' && choices.some((item) => item.value === '')) {
    return '';
  }

  const exact = choices.find((item) => item.value === requested || item.name === requested
    || id === 'model' && modelId(item.value) === requested);

  if (id === 'model' && choices.some((item) => item.value === flashModel)) {
    const pair = exact?.value ?? (requested.startsWith('[')
      ? requested : JSON.stringify(['deepseek-official', requested]));

    if (legacyFlash.includes(pair)) {
      return flashModel;
    }
  }

  return exact?.value;
}

/**
 * Уровень определяется заново после смены модели. Если medium отсутствует,
 * берём середину включённых уровней в порядке ACP, не учитывая off и «по умолчанию».
 */
export function middleEffort(choices: readonly Choice[]): string | undefined {
  const values = choices.map(({ value }) => value);
  const levels = values.filter((value) => value && value !== 'off' && value !== 'default');

  return levels.includes('medium') ? 'medium' : levels[Math.floor((levels.length - 1) / 2)];
}

/**
 * Флаги сильнее сохранённого выбора. У продолжаемой сессии есть собственная
 * конфигурация, а снятая с публикации модель не должна ломать следующий запуск.
 */
export function startupModel(
  config: unknown, requested: ChatSelection, saved: ChatSelection, resumed: boolean,
): string | undefined {
  if (requested.model || resumed) {
    return requested.model;
  }

  const { choices } = configChoice(config, 'model');
  const previous = saved.model && resolveChatOption('model', choices, saved.model);

  return previous || choices[0]?.value;
}

/**
 * Уровень из файла относится только к сохранённой модели. Выбор читается
 * по подтверждённому каталогу, включая пустой ID штатного режима GLM.
 */
export function startupEffort(
  config: unknown, requested: ChatSelection, saved: ChatSelection, resumed: boolean,
): string | undefined {
  if (requested.effort !== undefined || resumed) {
    return requested.effort;
  }

  const model = configChoice(config, 'model');
  const { choices } = configChoice(config, 'reasoning_effort');
  const same = model.current && saved.model
    && model.current === resolveChatOption('model', model.choices, saved.model);

  if (same && saved.effort !== undefined && choices.some(({ value }) => value === saved.effort)) {
    return saved.effort;
  }

  return middleEffort(choices);
}

/**
 * Для каждого исполнителя свой небольшой файл, общий для режимов доступа и папок.
 * Параллельные чаты разных исполнителей не перезаписывают выбор друг друга.
 */
function selectionPath(provider: ChatProvider): string {
  return join(deepseekHome(), 'cli', 'preferences', provider + '.json');
}

/**
 * Из чужой или повреждённой записи не берём аргументы команд, пути или ключи.
 * Даже прочитанные строки применяются только после сверки с текущим каталогом.
 */
export async function readSelection(provider: ChatProvider): Promise<ChatSelection> {
  try {
    const raw = await readFile(selectionPath(provider), 'utf8');
    const { model, effort } = record(JSON.parse(raw));

    return {
      model: typeof model === 'string' ? model : undefined,
      effort: typeof effort === 'string' ? effort : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * В историю выбора попадают только принятые Harness значения. Замена файла
 * атомарна, при сбое временная копия убирается и прежний выбор остаётся на диске.
 */
export async function writeSelection(provider: ChatProvider, selection: ChatSelection): Promise<void> {
  const file = selectionPath(provider);
  const temp = file + '.' + randomUUID() + '.tmp';
  const { model, effort } = selection;

  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, JSON.stringify({ model, effort }) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
