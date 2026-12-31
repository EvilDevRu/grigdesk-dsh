/** Хост выбирает ключ и адрес. Модель распоряжается только параметрами операции. */
export interface MediaRoute {
  provider: 'qwen' | 'glm';
  api: string;
  plan: boolean;
}

export type Fields = Record<string, unknown>;
export type MediaTool = 'generate_image' | 'edit_image' | 'generate_video' | 'extend_video';

const services = new Set([
  'dashscope-intl.aliyuncs.com', 'dashscope.aliyuncs.com', 'dashscope-us.aliyuncs.com',
  ...['token-plan', 'ap-southeast-1', 'cn-beijing', 'cn-hongkong', 'eu-central-1',
    'ap-northeast-1', 'us-east-1'].map((region) => region + '.maas.qwencloudapi.com'),
]);

/**
 * Для подписки не подставляем запасной платный адрес. Пользовательские прокси,
 * старый Coding Plan Alibaba и Z.ai Coding Plan отдельный API генерации не получают.
 */
export function mediaRoute(provider: string, endpoint: string): MediaRoute | undefined {
  if (provider === 'glm' && endpoint === 'api') {
    return {
      provider,
      api: 'https://api.z.ai/api/paas/v4',
      plan: false,
    };
  }

  const url = URL.parse(endpoint);

  if (provider === 'qwen' && url && services.has(url.hostname)
    && url.protocol === 'https:' && !url.port && !url.username && !url.password
    && !url.search && !url.hash && /^\/compatible-mode\/v1\/?$/u.test(url.pathname)) {
    return {
      provider,
      api: url.origin + '/api/v1',
      plan: url.hostname.startsWith('token-plan.'),
    };
  }

  return undefined;
}

const descriptions = {
  generate_image: 'Создать изображение по описанию.',
  edit_image: 'Изменить изображения. При наличии маски укажи её отдельным файлом.',
  generate_video: 'Создать видео по тексту или референсам.',
  extend_video: 'Продолжить видео. Укажи направление в описании. Возможна выдача только нового фрагмента.',
};
export const toolNames = Object.keys(descriptions) as MediaTool[];
const sizes = ['1280x720', '720x1280', '1024x1024', '1920x1080', '1080x1920', '2048x1080', '3840x2160'];

/**
 * Описания DSH и MCP строятся одной функцией. Разрешение на списание
 * и выходной путь никогда не являются аргументами инструмента.
 */
export function mediaDescriptor(route: MediaRoute, name: MediaTool) {
  const glm = route.provider === 'glm';
  const video = name.endsWith('_video');
  const extend = name === 'extend_video';
  const edit = name === 'edit_image';

  if (glm && (edit || extend)) {
    return undefined;
  }

  const prime = route.api.startsWith('https://us-east-1.') ? 'happywan-prime-us' : 'happywan-prime';
  const models = glm ? [video ? 'cogvideox-3' : 'glm-image']
    : video ? route.plan ? ['happywan'] : ['happywan', prime] : ['qwen-image-3.5', 'qwen-image-3.0-pro'];
  const properties: Record<string, Fields> = {
    prompt: { type: 'string', description: 'Полный текст для отправки сервису.' },
    model: {
      type: 'string',
      enum: models,
      description: 'По умолчанию ' + models[0],
    },
    size: {
      type: 'string',
      ...(video ? {
        enum: glm ? sizes : route.plan ? ['480P', '720P', '1080P'] : ['480P', '720P', '1080P', '4K'],
      } : {}),
      description: video ? 'Разрешение. 4K только у Prime.' : 'Размер в пикселях, пример 1280x1280.',
    },
  };

  if (edit || video && !extend) {
    properties.images = {
      type: 'array',
      items: { type: 'string' },
      description: glm ? 'Локальные файлы первого и последнего кадров.'
        : 'Локальные пути к изображениям в порядке ссылок в описании.',
    };
  }
  if (edit) {
    properties.mask = { type: 'string', description: 'Маска-референс. Белым выделено место изменения.' };
  }
  if (!glm && !video) {
    properties.transparent = { type: 'boolean', description: 'Прозрачный фон, только Qwen-Image-3.5.' };
  }
  if (video) {
    properties.duration = { type: 'integer', description: glm ? '5 или 10 секунд.' : 'От 2 до 45 секунд.' };
    properties.audio = { type: 'boolean', description: 'Сгенерировать звук. По умолчанию выключено.' };

    if (!glm) {
      properties.video = { type: 'string', description: 'MP4 из рабочей папки или публичный HTTPS URL.' };
    }
  }

  return {
    name,
    description: descriptions[name] + ' Расходует квоту после разового разрешения. Верни путь к результату.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      required: ['prompt', ...(edit ? ['images'] : extend ? ['video'] : [])],
    },
  };
}

export class MediaError extends Error {}

/**
 * Наружу разрешены только наши сообщения. Сетевые ошибки могут содержать адрес
 * загрузки или подписанную ссылку, поэтому транспорт скрывает их от модели.
 */
export function requireMedia(value: unknown, reason: string): asserts value {
  if (!value) {
    throw new MediaError(reason);
  }
}

/**
 * Проверки выполняются повторно в доверенном процессе даже для вызовов без
 * валидации MCP. В подтверждение и запрос попадает один снимок параметров.
 */
export function mediaRequest(route: MediaRoute, name: MediaTool, raw: Fields) {
  const spec = toolNames.includes(name) && mediaDescriptor(route, name);

  requireMedia(spec && Object.keys(raw).every((key) => Object.hasOwn(spec.inputSchema.properties, key)),
    'Недоступная операция или неизвестное поле.');

  const fields = spec.inputSchema.properties;
  const models = fields.model!.enum as string[];
  const model = raw.model ?? models[0];
  const prompt = raw.prompt;
  const glm = route.provider === 'glm';
  const video = name.endsWith('_video');
  const size = raw.size ?? (video ? glm ? '1920x1080' : '720P' : '1280x1280');
  const duration = raw.duration ?? 5;
  const images: unknown = raw.images ?? [];
  const mask = raw.mask;
  const source = raw.video;
  const path = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
    && v.length <= 2048 && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(v);

  requireMedia(typeof model === 'string' && models.includes(model), 'Модель недоступна на этом подключении.');
  requireMedia(typeof prompt === 'string' && prompt.trim() && prompt.length <= (glm && video ? 512 : 4000)
    && !/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(prompt),
  'Нужно описание допустимой длины.');
  requireMedia(typeof size === 'string', 'Нужен размер.');
  requireMedia(Array.isArray(images) && images.every(path) && (name !== 'edit_image' || images.length),
    'Нужны пути к изображениям.');
  requireMedia(mask === undefined || path(mask) && model === 'qwen-image-3.5', 'Проверьте маску.');
  requireMedia(images.length + Number(!!mask) <= (glm ? 2 : model === 'qwen-image-3.0-pro' ? 3 : 10),
    'Слишком много референсов.');
  requireMedia((source === undefined && name !== 'extend_video') || path(source),
    'Требуется исходное видео.');
  requireMedia((raw.audio === undefined || typeof raw.audio === 'boolean')
    && (raw.transparent === undefined || typeof raw.transparent === 'boolean' && model === 'qwen-image-3.5'),
  'Неверные параметры звука или прозрачности.');

  if (video) {
    requireMedia((fields.size!.enum as string[]).includes(size) && !(size === '4K' && model === 'happywan'),
      'Разрешение недоступно для модели.');
    requireMedia(typeof duration === 'number' && Number.isInteger(duration)
      && (glm ? [5, 10].includes(duration) : duration >= 2 && duration <= 45), 'Проверьте длительность.');
  } else {
    const [width = 0, height = 0] = size.split('x').map(Number);
    const pixels = width * height;

    requireMedia(/^\d{3,4}x\d{3,4}$/u.test(size) && (glm
      ? width % 32 === 0 && height % 32 === 0 && (Math.min(width, height) >= 1024
        && Math.max(width, height) <= 2048 || size === '1728x960' || size === '960x1728')
      : pixels >= 512 ** 2 && pixels <= 2048 ** 2 && Math.max(width, height) <= 8 * Math.min(width, height)),
    'Проверьте размер изображения.');
  }

  const files: string[] = [...images, ...(mask ? [mask] : [])];
  const action = [model, size, ...(video ? [duration + ' с', raw.audio ? 'со звуком' : 'без звука'] : []),
    ...(raw.transparent ? ['RGBA'] : []), route.plan ? 'Token Plan' : 'платный API'].join(' · ');
  const summary = [action, ...files.map((file, i) => (i === images.length ? 'Маска ' : 'Файл ') + file),
    ...(source ? ['Видео ' + source] : []), 'Описание ' + prompt].join('\n');

  return {
    name,
    model,
    prompt,
    size,
    files,
    source,
    mask,
    summary,
    video,
    duration: Number(duration),
    audio: raw.audio === true,
    transparent: raw.transparent === true,
  };
}

export type MediaRequest = ReturnType<typeof mediaRequest>;
