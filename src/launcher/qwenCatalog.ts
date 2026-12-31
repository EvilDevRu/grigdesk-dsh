import { record } from './chatAcp.ts';

type Fields = Record<string, unknown>;

const family = /^(?:qwen|qwq|qvq)(?:[\d./-]|$)/iu;
const other = /^(?:tts|asr|embedding|rerank(?:er)?|image|video|speech|realtime|audio|live)$/iu;
const valid = /^[\w.\-:/]+$/u;
const newer = new Set(['qwen4-max', 'qwen4-35b-a3b']);
const previous = /^qwen3\.(?:8-(?:max(?:-\d{4})?|flash|omni-flash|2\.4t-a95b|27b)|6-flash)$/u;

/**
 * Ручной выбор допускает новые чатовые модели. Известные имена генераторов
 * и служебных семейств отбрасываем и для списка, и для явного параметра.
 */
export function qwenChatId(id: unknown): id is string {
  return typeof id === 'string' && valid.test(id) && !id.split(/[._/-]/u).some((piece) => other.test(piece))
    && !/^(?:happywan|happyoyster|happyhorse|wan\d*\.\d+-)/iu.test(id);
}

/**
 * Собираем модели в порядке ответа. Явно объявленный нетекстовый выход
 * исключает запись даже при знакомом имени. Неизвестные модальности допустимы.
 */
export function qwenEntries(body: unknown): Map<string, Fields> {
  const data = record(body).data;
  const entries = new Map<string, Fields>();

  for (const raw of Array.isArray(data) ? data : []) {
    const item = record(raw);
    const id = item.id;
    const output = record(item.architecture).output_modalities;

    if (qwenChatId(id) && family.test(id) && !entries.has(id)
      && (!Array.isArray(output) || output.includes('text'))) {
      entries.set(id, item);
    }
  }

  return entries;
}

function tokens(...values: unknown[]): number | undefined {
  return values.find((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 1);
}

/**
 * Паспорт дополняет только официальные маршруты. Лимиты сервиса приоритетнее.
 * Harness резервирует ответ целиком, поэтому оставляем не менее половины под вход.
 */
export function qwenModel(id: string, official: boolean, entry: Fields = {}) {
  const top = record(entry.top_provider);
  const limit = record(entry.limit);
  const modern = official && newer.has(id);
  const legacy = official && previous.test(id);
  const plus = official && /^qwen3\.(?:6-plus|7-(?:flash|max|plus))$/u.test(id);
  const large = modern || legacy || plus;
  const contextWindow = tokens(top.context_length, entry.context_length, entry.context_window,
    entry.max_model_len, limit.context) ?? (large ? 1_000_000 : 32_768);
  const output = tokens(top.max_completion_tokens, entry.max_completion_tokens,
    entry.max_output_tokens, limit.output) ?? (modern ? 262_144
    : large ? id.startsWith('qwen3.6-') ? 65_536 : 131_072 : 8192);
  const inputs = record(entry.architecture).input_modalities;
  const vision = Array.isArray(inputs) ? inputs.includes('image') : modern
    || legacy && id !== 'qwen3.8-2.4t-a95b' || plus && id !== 'qwen3.7-max';
  const effort = record(record(entry.capabilities).reasoning);
  const levels = effort.effort ?? effort.efforts;
  const supported = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  const declared = Array.isArray(levels) && levels.some((level) => supported.has(level))
    && levels.every((level) => supported.has(level) || level === 'none');
  const enabled = declared ? levels.filter((level) => supported.has(level))
    : modern ? ['low', 'high', 'xhigh'] : legacy ? ['low', 'medium', 'xhigh'] : [];
  const off = declared ? levels.includes('none') || effort.toggle === true : true;
  const reasoning = effort.supported !== false && enabled.length > 0;
  const toggle = effort.format === 'dashscope-effort' || effort.toggle === true || legacy;

  return {
    id, contextWindow, maxTokens: Math.min(output, Math.floor(contextWindow / 2)),
    ...(vision || Array.isArray(inputs) ? { input: vision ? ['text', 'image'] : ['text'] } : {}),
    ...(reasoning ? { reasoningEfforts: {
      ...(off ? { off: 'none' } : {}),
      ...Object.fromEntries(enabled.map((level) => [level, level])),
    } } : {}),
    ...(official || reasoning ? { compat: {
      ...(official ? {
        maxTokensField: 'max_tokens', supportsStore: false, supportsDeveloperRole: false,
      } : {}),
      ...(reasoning ? { supportsReasoningEffort: true, thinkingFormat: toggle ? 'qwen' : 'openai' } : {}),
    } } : {}),
  };
}
