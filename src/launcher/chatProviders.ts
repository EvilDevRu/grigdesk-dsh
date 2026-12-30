import type { ChatSelection } from './chatModels.ts';
import type { ChatMode, ChatOptions, ChatProvider } from './chatProfile.ts';
import type { Choice, TuiView } from './tui/view.ts';

export type ChatTarget = ChatOptions & { provider: ChatProvider; mode: ChatMode };

export const providerChoices: Choice<ChatProvider>[] = [
  { value: 'deepseek', name: 'DeepSeek' },
  { value: 'glm', name: 'GLM (Z.ai)' },
  { value: 'qwen', name: 'Qwen' },
];
export const modeChoices: Choice<ChatMode>[] = [
  { value: 'ask', name: 'Спрашивать' },
  { value: 'workspace-write', name: 'Авто' },
  { value: 'read-only', name: 'Только чтение' },
];
export const modeDetails = {
  ask: 'Подтверждать каждую правку и команду',
  'workspace-write': 'Разрешить правки и команды в проекте',
  'read-only': 'Читать файлы без изменений',
};

/**
 * В списке видно, к какой модели вернётся каждый исполнитель. Наличие
 * ключа проверяется локально, без пробного запроса к остальным сервисам.
 */
export function providerDetail(provider: ChatProvider, selection: ChatSelection): string {
  const configured = provider === 'deepseek' ? process.env.DEEPSEEK_API_KEY
    : provider === 'glm' ? process.env.ZAI_API_KEY || process.env.ZAI_CODING_API_KEY
      : process.env.QWEN_API_KEY;

  if (!configured) {
    return 'Нужен ключ · dsh login ' + provider;
  }
  if (!selection.model) {
    return 'Первая модель из каталога';
  }

  const effort = selection.effort === '' ? 'default' : selection.effort;
  return effort ? selection.model + ' · ' + effort : selection.model;
}

/**
 * Набор прав определяется конкретным исполнителем. При смене подключения
 * нельзя незаметно превратить «Спрашивать» в автоматическую запись.
 */
export function accessChoices(options: ChatOptions, provider: ChatProvider): Choice<ChatMode>[] {
  return modeChoices.filter(({ value }) => {
    if (options.schedule) {
      return value === 'workspace-write';
    }
    if (value === 'read-only') {
      return !options.writableRoots?.length;
    }

    return value !== 'ask' || provider === 'glm';
  });
}

/**
 * Старт и /provider используют один выбор подключения. Маршруты Z.ai и Qwen
 * сохраняются до выхода из программы, а ID сессии и модель между ними не передаются.
 * При отмене любого шага исходные параметры остаются нетронутыми.
 */
export async function chooseTarget(
  view: TuiView, options: ChatOptions, next?: ChatProvider,
): Promise<ChatTarget | undefined> {
  const provider = next ?? options.provider ?? (options.schedule ? 'glm'
    : await view.pick('Исполнитель', providerChoices));

  if (!provider) {
    return;
  }
  if (options.schedule && provider !== 'glm') {
    throw new Error('Смена исполнителя недоступна с --schedule. Запустите dsh chat без этого флага.');
  }

  const modes = accessChoices(options, provider);
  let mode = options.mode;
  if (next && mode && !modes.some((item) => item.value === mode)) {
    const choices = [...modes].reverse();

    mode = await view.pick('У исполнителя нет режима «Спрашивать» · выберите доступ', choices);
  } else if (!mode) {
    mode = await view.pick('Доступ к файлам', modes);
  }
  if (!mode) {
    return;
  }

  const target: ChatTarget = { ...options, provider, mode };
  if (next) {
    target.model = undefined;
    target.effort = undefined;
    target.last = false;
    target.resume = undefined;
  }

  if (provider === 'glm' && !target.glmMode && process.env.ZAI_API_KEY && process.env.ZAI_CODING_API_KEY) {
    target.glmMode = await view.pick('Подключение GLM', [
      { value: 'api', name: 'Z.ai API' },
      { value: 'coding-plan', name: 'Z.ai Coding Plan' },
    ] as const);
    if (!target.glmMode) {
      return;
    }
  }

  if (provider === 'qwen' && process.env.QWEN_API_KEY
    && !target.qwenService && !target.grigdeskQwenService && !process.env.QWEN_BASE_URL) {
    target.qwenService = await view.pick('Подключение Qwen', [
      { value: 'model-studio', name: 'Alibaba Model Studio' },
      { value: 'token-plan', name: 'QwenCloud Token Plan' },
    ] as const);
    if (!target.qwenService) {
      return;
    }
  }

  return target;
}
