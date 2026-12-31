import fs, { constants, type BigIntStats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { sha256File } from './hash.ts';
import { acquireDirectoryLock, type DirectoryLockOptions } from './directoryLock.ts';
import { portableLinkTarget } from './files.ts';
import type { createPayloadCodec, PayloadDescriptor, PayloadEntry, PayloadSink } from './payloadArchive.ts';

export interface ExtractionOptions {
  cacheDir: string;
  packageId: string;
  payload: PayloadDescriptor;
  archive: () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  fileSystem?: {
    write?(fd: number, bytes: Uint8Array): number;
    hashFile?(file: string): Promise<string>;
  };
  fullVerify?: boolean;
  repairMarker?: boolean;
  afterReady?(directory: string): Promise<void>;
  lockOptions?: DirectoryLockOptions;
}

/**
 * В Windows открытый файл в уже проверенном дереве может временно препятствовать
 * переименованию каталога. Ждём под тем же package lock, без копирования и замены
 * появившейся цели. После успешного rename вызывающий снова проверит всё дерево.
 */
export async function publishPayloadDirectory(
  staging: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  rename = fsp.rename,
  wait: (ms: number) => Promise<void> = delay,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(staging, target);

      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      if (platform !== 'win32' || attempt >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
        throw error;
      }

      await wait(Math.min(100 * 2 ** attempt, 1000));

      try {
        await fsp.lstat(target);
      } catch (check) {
        if ((check as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }

        throw check;
      }

      throw error;
    }
  }
}

/**
 * Общий кэш получает codec и ошибки своего пакета, не выбирая папку данных потребителя.
 * Публикация, проверка и afterReady выполняются под одним package lock.
 */
export function createPayloadCache(
  codec: ReturnType<typeof createPayloadCodec>,
  invalidPayload: () => never,
  invalidCache: () => never,
) {
  const { consumePayloadArchive, decodePayloadDescriptor, payloadLinkKinds } = codec;
  const windows = process.platform === 'win32';

  function absoluteCache(value: string): string {
    if (!path.isAbsolute(value) || path.parse(value).root === value) {
      invalidCache();
    }

    return value;
  }

  /**
   * Только приватный обычный каталог текущего пользователя может владеть cache и staging.
   * Symlink вместо cache не получает побочных файлов и не исправляется изменением прав.
   */
  async function privateDirectory(directory: string): Promise<void> {
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });

    const stat = await fsp.lstat(directory);

    if (!stat.isDirectory() || (!windows && (stat.mode & 0o077) !== 0)
      || (process.getuid && stat.uid !== process.getuid())) {
      invalidCache();
    }
  }

  /**
   * Файл создаётся эксклюзивно без следования ссылке, а запись учитывает короткий write.
   * Оригинальный mode применяется только после получения всех проверенных байтов.
   */
  function openSink(
    directory: string,
    entry: PayloadEntry & { type: 'file' },
    write: (fd: number, bytes: Uint8Array) => number,
  ): PayloadSink {
    const file = path.join(directory, entry.path);
    const fd = fs.openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      | constants.O_NOFOLLOW, 0o600);
    let closed = false;

    return {
      /**
       * Короткая запись продолжается с оставшихся байтов, нулевой write даёт отказ.
       * FS seam позволяет проверить ENOSPC без настоящего заполнения диска.
       */
      write(bytes) {
        let offset = 0;

        while (offset < bytes.length) {
          const written = write(fd, bytes.subarray(offset));

          if (written === 0) {
            throw Object.assign(new Error('Не удалось записать payload'), { code: 'EIO' });
          }

          offset += written;
        }
      },
      close() {
        fs.fchmodSync(fd, entry.mode);
        fs.closeSync(fd);
        closed = true;
      },
      abort() {
        if (!closed) {
          fs.closeSync(fd);
          closed = true;
        }
      },
    };
  }

  /**
   * Индекс задаёт относительную цель внутри пакета. В абсолютную junction
   * превращаем только канонический путь без смены тома и выхода из пакета.
   */
  function windowsJunctionTarget(root: string, entry: PayloadEntry & { type: 'link' }): string {
    const parent = path.dirname(path.join(root, entry.path));
    const target = path.resolve(parent, entry.target);
    const relative = path.relative(root, target);

    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || portableLinkTarget(path.relative(parent, target)) !== entry.target) {
      invalidPayload();
    }

    return target;
  }

  /**
   * Приватный staging получает файлы раньше ссылок, поэтому ZIP не пишет сквозь link.
   * Каталоги сначала доступны владельцу для записи, затем получают исходные modes.
   */
  async function extractInto(directory: string, options: ExtractionOptions, target: string): Promise<void> {
    const directories = options.payload.entries.filter((entry) => entry.type === 'dir')
      .sort((left, right) => left.path.split('/').length - right.path.split('/').length);

    for (const entry of directories) {
      await fsp.mkdir(path.join(directory, entry.path), { mode: 0o700 });
    }

    const write = options.fileSystem?.write ?? fs.writeSync;

    await consumePayloadArchive(options.archive(), options.payload, (entry) => (
      openSink(directory, entry, write)
    ));

    const kinds = windows ? payloadLinkKinds(options.payload.entries) : undefined;

    for (const entry of options.payload.entries) {
      if (entry.type === 'link') {
        const file = path.join(directory, entry.path);
        const kind = kinds?.get(entry.path);

        // Для каталогов Windows junction не требует права создания symlink.
        // Абсолютная цель привязана к опубликованному имени, а не к staging.
        if (kind === 'dir') {
          const linked = windowsJunctionTarget(target, entry);

          await fsp.symlink(linked, file, 'junction');
        } else {
          await fsp.symlink(entry.target, file, kind);
        }
      }
    }

    for (const entry of directories.reverse()) {
      await fsp.chmod(path.join(directory, entry.path), entry.mode);
    }
  }

  const statFields = ['ino', 'size', 'mode', 'mtimeNs', 'ctimeNs'] as const;

  interface ReadySnapshot {
    root: string[];
    entries: string[][];
  }

  /**
   * BigInt значения сохраняются decimal strings без потери наносекунд и inode.
   * Порядок полей фиксирован в marker, записи идут в порядке защищённого payload index.
   */
  function fingerprint(stat: BigIntStats): string[] {
    return statFields.map((field) => stat[field].toString());
  }

  /**
   * Полный состав обходится без следования ссылкам, каждый путь получает bigint lstat.
   * Проверка target/containment ссылок нужна полному пути; быстрый сверяет их inode/ctime.
   */
  function inspectTree(
    directory: string,
    payload: PayloadDescriptor,
    links: boolean,
    published = directory,
  ): ReadySnapshot {
    const root = fs.lstatSync(directory, { bigint: true });

    if (!root.isDirectory() || (!windows && (root.mode & 0o077n) !== 0n)
      || process.getuid && root.uid !== BigInt(process.getuid())) {
      invalidPayload();
    }

    const expected = new Map(payload.entries.map((entry, index) => [entry.path, { entry, index }]));
    const entries: string[][] = new Array(payload.entries.length);
    let count = 0;

    /**
     * Неизвестный путь, иной type/mode/size и пропуск записи запрещают reuse.
     * Синхронный lstat не создаёт десятки тысяч promises на критическом пути startup.
     */
    function visit(relative: string): void {
      for (const name of fs.readdirSync(path.join(directory, relative))) {
        const item = relative ? `${relative}/${name}` : name;

        if (item === '.ready.json') {
          continue;
        }

        const selected = expected.get(item);
        const file = path.join(directory, item);
        const stat = fs.lstatSync(file, { bigint: true });

        if (!selected || (!windows && (stat.mode & 0o777n) !== BigInt(selected.entry.mode))) {
          invalidPayload();
        }

        const { entry, index } = selected;

        entries[index] = fingerprint(stat);
        count += 1;

        if (entry.type === 'file' && stat.isFile() && stat.size === BigInt(entry.size)
          && (!windows || (stat.mode & 0o200n) === 0n)) {
          continue;
        }

        if (entry.type === 'dir' && stat.isDirectory()) {
          visit(item);
        } else if (entry.type === 'link' && stat.isSymbolicLink()) {
          if (links || windows) {
            const raw = fs.readlinkSync(file);
            const junction = windows && path.isAbsolute(raw);
            let check = file;

            if (junction) {
              const name = path.posix.join(path.posix.dirname(entry.path), entry.target);

              if (raw !== windowsJunctionTarget(published, entry) || expected.get(name)?.entry.type !== 'dir') {
                invalidPayload();
              }

              // До rename конечного каталога ещё нет. Сверяем будущий путь
              // и его фактическую цель в staging, после rename — саму junction.
              if (published !== directory) {
                check = path.join(directory, name);
              }
            } else if (portableLinkTarget(raw) !== entry.target) {
              invalidPayload();
            }

            const resolved = path.relative(directory, fs.realpathSync(check));

            if (resolved === '..' || resolved.startsWith(`..${path.sep}`) || path.isAbsolute(resolved)) {
              invalidPayload();
            }
          }
        } else {
          invalidPayload();
        }
      }
    }

    visit('');

    if (count !== expected.size) {
      invalidPayload();
    }

    return { root: fingerprint(root), entries };
  }

  /**
   * Любое изменение kernel fingerprint или состава требует полной проверки.
   * Значения marker не исполняются и сравниваются с каждой фактической записью.
   */
  function sameSnapshot(value: ReadySnapshot, actual: ReadySnapshot): boolean {
    const same = (left: unknown, right: string[]) => Array.isArray(left)
      && left.length === statFields.length && right.every((field, index) => field === left[index]);

    return same(value.root, actual.root) && Array.isArray(value.entries)
      && value.entries.length === actual.entries.length
      && actual.entries.every((entry, index) => same(value.entries[index], entry));
  }

  /**
   * Полный путь проверяет hashes, targets и modes независимо от marker snapshots.
   * Повторный lstat после чтения не позволяет записать snapshot изменившегося при hash файла.
   */
  async function fullSnapshot(
    directory: string,
    options: ExtractionOptions,
    published = directory,
  ): Promise<ReadySnapshot> {
    const snapshot = inspectTree(directory, options.payload, true, published);
    const files = options.payload.entries.filter((entry) => entry.type === 'file');
    const hash = options.fileSystem?.hashFile ?? sha256File;

    for (let start = 0; start < files.length; start += 16) {
      await Promise.all(files.slice(start, start + 16).map(async (entry) => {
        if (await hash(path.join(directory, entry.path)) !== entry.sha256) {
          invalidPayload();
        }
      }));
    }

    if (!sameSnapshot(snapshot, inspectTree(directory, options.payload, true, published))) {
      invalidPayload();
    }

    return snapshot;
  }

  /**
   * Marker обновляется под package lock через существующий inode без создания directory entry.
   * Это сохраняет root mtime/ctime; O_NOFOLLOW запрещает запись сквозь подменённый marker-link.
   */
  async function writeReady(
    directory: string,
    options: ExtractionOptions,
    snapshot: ReadySnapshot,
  ): Promise<void> {
    const file = path.join(directory, '.ready.json');
    const named = await fsp.lstat(file, { bigint: true });

    if (!named.isFile() || named.nlink !== 1n) {
      invalidPayload();
    }

    const handle = await fsp.open(file, constants.O_WRONLY | constants.O_NOFOLLOW);

    try {
      const opened = await handle.stat({ bigint: true });

      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== named.dev || opened.ino !== named.ino) {
        invalidPayload();
      }

      await handle.truncate(0);
      await handle.writeFile(JSON.stringify({
        format: 2,
        packageId: options.packageId,
        payloadSha256: options.payload.sha256,
        statFields,
        ...snapshot,
      }));
    } finally {
      await handle.close();
    }
  }

  /**
   * Быстрый reuse требует согласованных identity, состава и kernel fingerprints.
   * Сервер восстанавливает только marker после полного verify; payload bytes не исправляет.
   */
  async function verifyMaterialized(directory: string, options: ExtractionOptions): Promise<void> {
    const markerPath = path.join(directory, '.ready.json');
    let marker: Record<string, unknown> | undefined;

    try {
      let stat = await fsp.lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }

        return null;
      });

      if (!stat) {
        if (!options.repairMarker) {
          invalidPayload();
        }

        await fsp.writeFile(markerPath, '', { flag: 'wx', mode: 0o600 });
        stat = await fsp.lstat(markerPath);
      }

      if (!stat.isFile() || stat.nlink !== 1 || (!windows && (stat.mode & 0o777) !== 0o600)) {
        invalidPayload();
      }

      try {
        const value: unknown = JSON.parse(await fsp.readFile(markerPath, 'utf8'));

        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('Marker не объект');
        }

        marker = value as Record<string, unknown>;
      } catch {
        if (!options.repairMarker) {
          invalidPayload();
        }
      }

      if (marker && (marker.packageId !== options.packageId
        || marker.payloadSha256 !== options.payload.sha256)) {
        invalidPayload();
      }

      const usable = marker?.format === 2
        && JSON.stringify(marker.statFields) === JSON.stringify(statFields);

      if (!options.repairMarker && !usable) {
        invalidPayload();
      }

      if (!options.fullVerify && usable) {
        let actual: ReadySnapshot | undefined;

        try {
          actual = inspectTree(directory, options.payload, false);
        } catch {
          // Расхождение состава переводит в полный путь, не разрешает reuse по одному marker.
        }

        if (actual && sameSnapshot(marker as unknown as ReadySnapshot, actual)) {
          return;
        }
      }

      await writeReady(directory, options, await fullSnapshot(directory, options));
    } catch {
      invalidPayload();
    }
  }

  /**
   * Приватная поставка публикуется одним rename после завершения архива.
   * Общий кэш не должен показывать другим процессам половину распаковки.
   */
  async function materializePayload(options: ExtractionOptions): Promise<string> {
    absoluteCache(options.cacheDir);

    if (!/^[a-f0-9]{64}$/u.test(options.packageId)) {
      invalidPayload();
    }

    const payload = decodePayloadDescriptor(options.payload);

    if (payload.entries.some((entry) => entry.path === '.ready.json'
      || entry.type === 'file' && ![0o444, 0o555].includes(entry.mode)
      || entry.type === 'dir' && ![0o700, 0o500].includes(entry.mode))) {
      invalidPayload();
    }

    const packages = path.join(options.cacheDir, 'packages');
    const target = path.join(packages, options.packageId);

    await privateDirectory(options.cacheDir);
    await privateDirectory(packages);

    const lockRoot = path.join(options.cacheDir, '.locks');

    await privateDirectory(lockRoot);

    const lock = await acquireDirectoryLock(path.join(lockRoot, options.packageId), options.lockOptions);

    try {
      for (const name of await fsp.readdir(packages)) {
        if (name.startsWith(`.${options.packageId}.staging-`)) {
          await fsp.rm(path.join(packages, name), { recursive: true, force: true });
        }
      }

      const existing = await fsp.lstat(target).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }

        return null;
      });

      if (existing) {
        await verifyMaterialized(target, { ...options, payload });

        await options.afterReady?.(target);

        return target;
      }

      const staging = await fsp.mkdtemp(path.join(packages, `.${options.packageId}.staging-`));

      try {
        await extractInto(staging, { ...options, payload }, target);
        await fsp.writeFile(path.join(staging, '.ready.json'), '', { flag: 'wx', mode: 0o600 });

        const selected = { ...options, payload };
        const snapshot = await fullSnapshot(staging, selected, target);

        await writeReady(staging, selected, snapshot);
        await publishPayloadDirectory(staging, target);
        snapshot.root = fingerprint(await fsp.lstat(target, { bigint: true }));

        if (windows && !sameSnapshot(snapshot, inspectTree(target, payload, true))) {
          invalidPayload();
        }

        await writeReady(target, selected, snapshot);

        await options.afterReady?.(target);

        return target;
      } finally {
        await fsp.rm(staging, { recursive: true, force: true, maxRetries: windows ? 3 : 0 });
      }
    } finally {
      await lock.release();
    }
  }

  return { materializePayload };
}
