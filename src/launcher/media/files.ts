import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { MediaError, requireMedia } from './catalog.ts';

export const mib = 1024 * 1024;

/**
 * Формат определяем по байтам. Расширение и Content-Type сервиса не дают
 * права записать произвольный ответ или файл с ошибкой как медиа.
 */
export function mediaFormat(bytes: Buffer, video: boolean): 'mp4' | 'png' | 'jpeg' | 'webp' {
  if (video) {
    requireMedia(bytes.length >= 16 && bytes.toString('latin1', 4, 8) === 'ftyp'
      && /^(?:isom|iso\d|mp4[12]|avc1|M4V |dash|MSNV)/u.test(bytes.toString('latin1', 8, 12)),
    'Ожидался файл MP4.');

    return 'mp4';
  }
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return 'png';
  }
  if (bytes.toString('hex', 0, 3) === 'ffd8ff') {
    return 'jpeg';
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return 'webp';
  }

  throw new MediaError('Ожидалось изображение PNG, JPEG или WebP.');
}

/**
 * Каталоги задаёт владелец разговора. До чтения сверяем физический путь
 * и уже открытый дескриптор, чтобы подмена файла не расширила область доступа.
 */
export async function readReference(file: string, roots: string[], max: number, signal: AbortSignal) {
  requireMedia(roots[0] && roots.every((root) => isAbsolute(root)), 'Не указана рабочая папка.');

  const path = resolve(roots[0], file);
  const allowed = roots.some((root) => {
    const rel = relative(root, path);

    return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
  });
  const denied = 'Разрешены только обычные файлы в рабочих папках без ссылок.';

  requireMedia(allowed && await realpath(path) === path, denied);

  const before = await lstat(path);

  requireMedia(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= max,
    'Недопустимый файл или превышен лимит объёма.');

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    const info = await handle.stat();

    requireMedia(info.dev === before.dev && info.ino === before.ino && info.size === before.size
      && await realpath(path) === path, denied);

    const bytes = Buffer.alloc(info.size);
    let offset = 0;

    while (offset < bytes.length) {
      signal.throwIfAborted();

      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);

      requireMedia(bytesRead, 'Исходный файл изменился.');
      offset += bytesRead;
    }

    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Каталог результатов подготовлен вызывающей стороной. Имя случайное, файлы
 * пользователя не заменяем. Незавершённая запись удаляется при отмене или сбое.
 */
export async function saveResult(folder: string, data: Buffer, video: boolean, signal: AbortSignal) {
  const format = mediaFormat(data, video);

  requireMedia(isAbsolute(folder) && await realpath(folder) === folder, 'Недоступна папка результатов.');
  signal.throwIfAborted();

  const output = join(folder, 'dsh-' + randomUUID() + '.' + format);
  const handle = await open(output, 'wx', 0o600);
  let complete = false;

  try {
    requireMedia(await realpath(output) === output, 'Папка результатов изменилась.');
    await handle.writeFile(data, { signal });
    signal.throwIfAborted();
    complete = true;

    return output;
  } finally {
    await handle.close();

    if (!complete) {
      await unlink(output).catch(() => undefined);
    }
  }
}
