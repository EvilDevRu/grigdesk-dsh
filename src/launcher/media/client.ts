import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { MediaError, mediaRequest, requireMedia } from './catalog.ts';
import type { Fields, MediaRequest, MediaRoute, MediaTool } from './catalog.ts';
import { mediaFormat, mib, readReference, saveResult } from './files.ts';

export interface MediaContext {
  route: MediaRoute;
  key: string;
  roots: string[];
  folder: string;
  signal: AbortSignal;
  confirm: (summary: string, signal: AbortSignal) => Promise<boolean>;
  fetcher?: typeof fetch;
  wait?: (signal: AbortSignal) => Promise<void>;
}

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function first(value: unknown) {
  return fields(Array.isArray(value) ? value[0] : undefined);
}

/**
 * Подписанные URL живут только в памяти транспорта. Отклоняем другой протокол,
 * локальные адреса, нестандартные порты и переадресации. Ключ туда не передаём.
 */
function storageUrl(value: unknown, glm: boolean) {
  const url = typeof value === 'string' && URL.parse(value);
  const domain = glm ? /\.(?:z\.ai|bigmodel\.cn|myqcloud\.com|zhipuai\.cn)$/u
    : /\.(?:aliyuncs\.com|qwencloudapi\.com|qwencloud\.com)$/u;

  requireMedia(url && url.protocol === 'https:' && !url.username && !url.password && !url.port
    && domain.test(url.hostname), 'Сервис вернул неизвестный адрес хранилища.');

  return url.href;
}

/**
 * Лимит действует и при отсутствии Content-Length, в том числе для ошибок
 * и сжатого ответа. Тело отказа может содержать URL и данные аккаунта.
 */
async function receive(response: Response, max: number) {
  const reader = response.body?.getReader();

  try {
    requireMedia(response.ok, 'Сервис медиа вернул HTTP ' + response.status + '.');
    requireMedia(reader && !(Number(response.headers.get('content-length')) > max),
      'Ответ слишком большой или пуст.');

    let size = 0;
    const parts: Uint8Array[] = [];

    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        return Buffer.concat(parts, size);
      }

      size += value.byteLength;
      requireMedia(size <= max, 'Ответ превышает лимит объёма.');
      parts.push(value);
    }
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
}

type Call = (path: string, body?: Fields, headers?: Record<string, string>) => Promise<Fields>;

/**
 * Для видео HappyWan принимает публичный адрес или временную ссылку своего
 * хранилища. На OSS уходит только файл с разовым разрешением этого же сервиса.
 */
async function sourceVideo(ctx: MediaContext, job: MediaRequest, api: Call): Promise<string | undefined> {
  const { source } = job;

  if (!source) {
    return;
  }
  if (/^https:\/\//iu.test(source)) {
    const url = URL.parse(source);

    requireMedia(url && !url.username && !url.password && !url.hash && !url.search && !url.port,
      'Для видео нужен публичный HTTPS URL без параметров или локальный MP4.');

    return url.href;
  }

  const bytes = await readReference(source, ctx.roots, 100 * mib, ctx.signal);

  mediaFormat(bytes, true);

  const policy = fields((await api('/uploads?action=getPolicy&model=' + job.model)).data);
  const file = randomUUID() + '.mp4';
  const form = new FormData();

  requireMedia(typeof policy.upload_dir === 'string' && /^[\w/-]+$/u.test(policy.upload_dir),
    'Сервис не выдал временную папку загрузки.');

  const key = policy.upload_dir + '/' + file;

  for (const [field, value] of Object.entries({
    OSSAccessKeyId: policy.oss_access_key_id,
    Signature: policy.signature,
    policy: policy.policy,
    'x-oss-object-acl': policy.x_oss_object_acl,
    'x-oss-forbid-overwrite': policy.x_oss_forbid_overwrite,
    key,
    success_action_status: '200',
  })) {
    requireMedia(typeof value === 'string' && value, 'Некорректное разрешение на временную загрузку.');
    form.append(field, value);
  }

  form.append('file', new Blob([bytes], { type: 'video/mp4' }), file);

  const response = await (ctx.fetcher ?? fetch)(storageUrl(policy.upload_host, false), {
    method: 'POST',
    body: form,
    signal: ctx.signal,
    redirect: 'error',
  });

  await response.body?.cancel();
  requireMedia(response.ok, 'Сервис отклонил временную загрузку MP4.');

  return 'oss://' + key;
}

/**
 * Референсы читаются после подтверждения. Ограничены и каждый файл, и
 * совокупный размер до кодирования в Base64.
 */
async function references(ctx: MediaContext, job: MediaRequest) {
  let remaining = 30 * mib;
  const images: string[] = [];
  const glm = ctx.route.provider === 'glm';

  for (const file of job.files) {
    const bytes = await readReference(file, ctx.roots, Math.min(remaining, (glm ? 5 : 10) * mib), ctx.signal);
    const format = mediaFormat(bytes, false);

    requireMedia(!glm || format !== 'webp', 'Для CogVideoX нужны кадры PNG или JPEG.');
    remaining -= bytes.length;
    images.push('data:image/' + format + ';base64,' + bytes.toString('base64'));
  }

  return images;
}

/**
 * Один POST на платную операцию. Ошибка сети после отправки не считается
 * разрешением создать ещё один заказ. Асинхронно читается только созданная задача.
 */
async function generate(ctx: MediaContext, job: MediaRequest, api: Call) {
  const images = await references(ctx, job);
  const { model, size, duration, audio } = job;
  const glm = ctx.route.provider === 'glm';
  const prompt = job.mask
    ? 'Последнее изображение — маска. Изменяй только белые участки первого изображения. ' + job.prompt
    : job.prompt;

  if (!job.video) {
    if (glm) {
      return first((await api('/images/generations', {
        model,
        size,
        prompt,
      })).data).url;
    }

    const content = [...images.map((image) => ({ image })), { text: prompt }];
    const response = await api('/services/aigc/multimodal-generation/generation', {
      model,
      input: { messages: [{ role: 'user', content }] },
      parameters: {
        size: size.replace('x', '*'),
        n: 1,
        prompt_extend: false,
        ...(job.transparent ? { force_rgba: true } : {}),
      },
    });
    const blocks = fields(first(fields(response.output).choices).message).content;

    return Array.isArray(blocks) && blocks.map(fields).find((block) => block.image)?.image;
  }

  const source = await sourceVideo(ctx, job, api);
  const media = [
    ...images.map((url) => ({ type: 'reference_image', url })),
    ...(source ? [{ type: 'reference_video', url: source }] : []),
  ];
  const kind = job.name === 'extend_video' ? 'extend' : media.length ? 'reference' : 'auto';
  const start = glm ? await api('/videos/generations', {
    model,
    size,
    prompt,
    duration,
    with_audio: audio,
    quality: 'speed',
    ...(images.length ? { image_url: images } : {}),
  }) : await api('/services/aigc/video-generation/video-synthesis', {
    model,
    input: { prompt, ...(media.length ? { media } : {}) },
    parameters: {
      reference_task_type: kind,
      resolution: size,
      ratio: 'adaptive',
      duration,
      audio,
    },
  }, {
    'X-DashScope-Async': 'enable',
    ...(source?.startsWith('oss://') ? { 'X-DashScope-OssResourceResolve': 'enable' } : {}),
  });
  const id = glm ? start.id : fields(start.output).task_id;

  requireMedia(typeof id === 'string' && /^[\w-]{1,160}$/u.test(id), 'Сервис не вернул номер видео.');

  for (;;) {
    ctx.signal.throwIfAborted();

    if (ctx.wait) {
      await ctx.wait(ctx.signal);
    } else {
      await delay(5000, undefined, { signal: ctx.signal });
    }

    const response = await api((glm ? '/async-result/' : '/tasks/') + id);
    const result = glm ? response : fields(response.output);

    if (result.task_status === (glm ? 'SUCCESS' : 'SUCCEEDED')) {
      return glm ? first(result.video_result).url : result.video_url;
    }

    requireMedia(['PENDING', 'RUNNING', 'PROCESSING', 'SUBMITTED'].includes(String(result.task_status)),
      'Сервис не завершил создание видео. Проверьте историю заданий до повтора.');
  }
}

/**
 * Только вызывающий хост может подтвердить списание. Сигнал охватывает очередь,
 * чтение, загрузку, ожидание видео и запись. Ошибки транспорта не уходят в чат.
 */
export async function runMedia(input: MediaContext, name: MediaTool, args: Fields) {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20 * 60_000)]);
  const ctx = { ...input, signal };
  const { route, key, fetcher = fetch } = ctx;
  let submitted = false;

  try {
    signal.throwIfAborted();

    const job = mediaRequest(route, name, args);

    requireMedia(key && await ctx.confirm(job.summary, signal), 'Генерация не подтверждена.');
    signal.throwIfAborted();

    /**
     * Ключ добавляется только к запросам к API текущего сервиса. С момента
     * отправки заказа любая ошибка требует проверки статуса перед повтором.
     */
    const call: Call = async (path, body, headers) => {
      signal.throwIfAborted();
      submitted ||= !!body;

      const response = await fetcher(route.api + path, {
        method: body ? 'POST' : 'GET',
        signal,
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: body && JSON.stringify(body),
      });
      const json = fields(JSON.parse((await receive(response, 2 * mib)).toString('utf8')));

      requireMedia(!json.error && !json.code, 'Сервис отклонил параметры генерации.');

      return json;
    };

    const url = storageUrl(await generate(ctx, job, call), route.provider === 'glm');
    const data = await receive(await fetcher(url, { signal, redirect: 'error' }),
      (job.video ? 150 : 32) * mib);
    const path = await saveResult(ctx.folder, data, job.video, signal);

    return {
      ok: true as const,
      model: job.model,
      path,
    };
  } catch (error) {
    const reason = signal.aborted ? 'Ожидание остановлено.'
      : error instanceof MediaError ? error.message : 'Не удалось прочитать файл или получить ответ сервиса.';
    const warning = submitted ? ' Заказ мог быть принят. Не повторяйте автоматически.' : '';

    return { ok: false as const, error: reason + warning };
  }
}
