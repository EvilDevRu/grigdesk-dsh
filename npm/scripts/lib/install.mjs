/**
 * Установка одной версии ELF: manifest релиза → asset платформы → поток во временный
 * файл с SHA-256 → атомарная публикация в versions/<tag> → ссылка current.
 * Уже установленная версия с совпавшей суммой не скачивается повторно.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  access, chmod, constants, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath,
  rename, rm, rmdir, symlink, writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import {
  binaryPath, currentLink, dataHome, downloadBase, versionDirectory, versionsDirectory,
} from './layout.mjs';
import { isReleaseAsset } from './platform.mjs';

const MANIFEST_FORMAT = 1;
const MANIFEST_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * Читает manifest.json релиза и выбирает asset платформы. Только полный SHA-256 и
 * положительный размер из манифеста дают право считать скачанные байты поставкой.
 */
export async function selectAsset({ tag, platform, env = process.env, fetchImpl = fetch }) {
  const url = `${downloadBase(env)}/${encodeURIComponent(tag)}/manifest.json`;
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`Релиз ${tag} не отдал manifest.json (HTTP ${response.status}): ${url}`);
  }

  const manifest = await response.json();
  const asset = Array.isArray(manifest?.assets) ? manifest.assets.find((entry) => (
    entry && typeof entry === 'object' && entry.file === platform.asset
    && /^[a-f0-9]{64}$/u.test(String(entry.sha256))
    && Number.isSafeInteger(entry.size) && entry.size > 0
  )) : undefined;

  if (manifest?.format !== MANIFEST_FORMAT || !asset) {
    throw new Error(`В релизе ${tag} нет проверенного asset ${platform.asset} в manifest.json`);
  }

  return { asset, manifest };
}

/**
 * Поток во временный файл целевого каталога: rename в пределах одной файловой системы
 * атомарен, поэтому недокачанный или побитый файл никогда не становится deepseek.
 */
export async function downloadVerified({ source, directory, name, sha256, size, fetchImpl = fetch }) {
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const partial = path.join(directory, `.partial-${randomBytes(6).toString('hex')}`);
  const response = await fetchImpl(source, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });

  if (!response.ok || !response.body) {
    throw new Error(`Не удалось скачать ${source} (HTTP ${response.status})`);
  }

  const declared = Number(response.headers.get('content-length'));
  const hash = createHash('sha256');
  let bytes = 0;
  const counter = new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      hash.update(chunk);
      controller.enqueue(chunk);
    },
  });

  try {
    await pipeline(response.body.pipeThrough(counter),
      createWriteStream(partial, { mode: 0o700, flags: 'wx' }));

    if (declared && declared !== bytes) {
      throw new Error(`Размер ${name} не совпал с объявленным: получено ${bytes}, ожидалось ${declared}`);
    }

    if (bytes !== size || hash.digest('hex') !== sha256) {
      throw new Error(`Контрольная сумма ${name} не совпала с manifest.json релиза`);
    }

    return partial;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/**
 * Автономный npm сразу ставит выбранный ELF. В GrigDesk postinstall готовит
 * отдельный файл для проверки сервером, даже при переустановке активного тега.
 * После одобрения повторно сверяем копию в целевом каталоге до публикации.
 * @param {{ tag: string, platform: { asset: string }, env?: NodeJS.ProcessEnv,
 *   log?: (line: string) => void, fetchImpl?: typeof fetch, activate?: boolean,
 *   stage?: string, approved?: string }} options
 */
export async function installVersion({
  tag, platform, env = process.env, log = () => {}, fetchImpl = fetch, activate = true,
  stage, approved,
}) {
  const home = dataHome(env);
  const binary = binaryPath(home, tag);
  const directory = versionDirectory(home, tag);
  const receipt = path.join(directory, 'asset.json');
  const staged = stage === undefined ? null : dataHome({ GRIGDESK_DEEPSEEK_DATA_HOME: stage });
  const candidate = staged && path.join(staged, 'deepseek');
  const preparing = staged !== null && approved === undefined;
  const asset = approved === undefined
    ? (await selectAsset({ tag, platform, env, fetchImpl })).asset
    : await approvedAsset(staged, tag, platform.asset, approved);
  const present = await readAssetReceipt(receipt);
  const cached = present?.tag === tag && present.file === asset.file && present.sha256 === asset.sha256
    && present.size === asset.size && await verifiedBinary(binary, asset);

  if (cached) {
    log(`deepseek ${tag} уже установлен: ${binary}`);

    if (preparing) {
      await copyFile(binary, candidate, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
  } else {
    const target = preparing ? staged : directory;
    const source = approved ? null : `${downloadBase(env)}/${encodeURIComponent(tag)}/${asset.file}`;

    if (source) {
      log(`Скачиваю ${source} (${Math.ceil(asset.size / 1048576)} МБ)…`);
    }

    const partial = approved ? await copyVerified(candidate, target, asset)
      : await downloadVerified({
        source, directory: target, name: asset.file, sha256: asset.sha256, size: asset.size, fetchImpl,
      });

    try {
      await chmod(partial, 0o755);
      if (preparing) {
        await link(partial, candidate);
      } else {
        await rename(partial, binary);
      }
    } finally {
      await rm(partial, { force: true });
    }
  }

  if (preparing || !cached) {
    const file = preparing ? path.join(staged, 'asset.json') : receipt;

    await writeReceipt(file, `${JSON.stringify({
      tag, file: asset.file, sha256: asset.sha256, size: asset.size,
    }, null, 2)}\n`);
  }

  if (preparing) {
    return candidate;
  }
  if (activate) {
    await switchCurrent(home, tag);
  }

  return binary;
}

/**
 * Между подготовкой и публикацией пакет мог смениться. Проверяем, что одобрение
 * относится именно к его тегу, платформе и байтам из исходного манифеста.
 */
async function approvedAsset(stage, tag, name, sha256) {
  const receipt = stage && await readAssetReceipt(path.join(stage, 'asset.json'));

  if (!receipt || receipt.tag !== tag || receipt.file !== name || receipt.sha256 !== sha256
    || !(await lstat(path.join(stage, 'deepseek'))).isFile()) {
    throw new Error('Для публикации нужен проверенный кандидат DSH');
  }

  return receipt;
}

/**
 * Временный каталог сервера и каталог версий могут быть на разных дисках.
 * Проверяем байты именно локальной копии, которую затем опубликует rename.
 */
async function copyVerified(candidate, directory, asset) {
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const partial = path.join(directory, `.partial-${randomBytes(6).toString('hex')}`);

  await copyFile(candidate, partial, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);

  try {
    if (!await verifiedBinary(partial, asset)) {
      throw new Error('Контрольная сумма кандидата DSH изменилась после проверки');
    }

    return partial;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/**
 * Ссылка current меняется через временную: читатель видит либо прежнюю версию,
 * либо новую целиком. Чужой файл или каталог с этим именем не перезаписывается.
 */
export async function switchCurrent(home, tag) {
  const link = currentLink(home);
  const temporary = `${link}.${randomBytes(6).toString('hex')}`;
  const info = await lstat(link).catch(() => null);

  if (info && !info.isSymbolicLink()) {
    throw new Error(`${link} занят обычным файлом или каталогом — уберите его вручную`);
  }

  await symlink(path.relative(home, versionDirectory(home, tag)), temporary);
  await rename(temporary, link);
}

/**
 * Только версии с квитанцией пакета участвуют в откате и очистке.
 * Символические ссылки на каталоги версий не принадлежат установщику.
 * @param {string} home
 */
export async function installedVersions(home, { includeDamaged = false } = {}) {
  const directory = versionsDirectory(home);

  const stat = await lstat(directory).catch((error) => {
    if (includeDamaged && error.code !== 'ENOENT') {
      throw error;
    }

    return null;
  });

  if (!stat?.isDirectory()) {
    return [];
  }

  const tags = await readdir(directory, { withFileTypes: true });
  const result = [];

  for (const entry of tags) {
    if (!entry.isDirectory() || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(entry.name)) {
      continue;
    }

    const receipt = await readAssetReceipt(path.join(directory, entry.name, 'asset.json'), includeDamaged);

    if (receipt?.tag === entry.name && (includeDamaged || await executable(binaryPath(home, entry.name)))) {
      result.push(entry.name);
    }
  }

  return result.sort();
}

/**
 * Пока не удалось снять все принадлежащие пакету файлы и ссылку, сохраняем
 * их в приватной папке на том же диске. При отказе возвращаем исходные имена.
 * Соседние файлы и каталоги без полной квитанции остаются на месте.
 */
export async function removeInstallation(home) {
  const tags = await installedVersions(home, { includeDamaged: true });

  if (!tags.length) {
    return;
  }
  if (await realpath(home) === path.parse(home).root) {
    throw new Error('Корень диска нельзя использовать для удаления DSH');
  }

  const link = currentLink(home);
  const target = await readlink(link).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'EINVAL') {
      throw error;
    }

    return null;
  });
  // Корень понадобится для снятия current или пустой папки versions.
  await access(home, constants.W_OK | constants.X_OK);
  const backup = await mkdtemp(path.join(versionsDirectory(home), '.remove-'));
  const moved = [];

  try {
    for (const tag of tags) {
      const directory = versionDirectory(home, tag);

      for (const name of ['deepseek', 'asset.json']) {
        const file = path.join(directory, name);
        const temporary = path.join(backup, `${tag}-${name}`);
        const info = await lstat(file).catch((error) => {
          if (error.code !== 'ENOENT' || name !== 'deepseek') {
            throw error;
          }

          return null;
        });

        if (!info) {
          continue;
        }
        if (!info.isFile()) {
          throw new Error(`Отказ удаления посторонней записи ${file}`);
        }

        await rename(file, temporary);
        moved.push({ file, temporary });
      }
    }

    if (tags.some((tag) => target === path.relative(home, versionDirectory(home, tag)))
      && target === await readlink(link)) {
      await rm(link);
    }
  } catch (error) {
    for (const { file, temporary } of moved.reverse()) {
      await rename(temporary, file);
    }

    await rmdir(backup);
    throw error;
  }

  for (const { temporary } of moved) {
    await rm(temporary);
  }

  await rmdir(backup);

  for (const tag of tags) {
    await removeEmptyDirectory(versionDirectory(home, tag));
  }

  await removeEmptyDirectory(versionsDirectory(home));
}

/**
 * Очистка оставляет каталоги с другими файлами. Прочие ошибки возвращаются
 * вызывающему, чтобы он мог повторить удаление до снятия npm-пакета.
 */
async function removeEmptyDirectory(directory) {
  await rmdir(directory).catch((error) => {
    if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) {
      throw error;
    }
  });
}

/**
 * Повреждённая или отсутствующая квитанция не подтверждает владение версией.
 * При удалении отказ чтения прерывает операцию до снятия команд.
 */
async function readAssetReceipt(file, removing = false) {
  try {
    if (!(await lstat(file)).isFile()) {
      return null;
    }

    const receipt = JSON.parse(await readFile(file, 'utf8'));

    if (!isReleaseAsset(receipt?.file) || !Number.isSafeInteger(receipt.size) || receipt.size <= 0
      || typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(receipt.sha256)) {
      return null;
    }

    return receipt;
  } catch (error) {
    if (removing && !(error instanceof SyntaxError) && error.code !== 'ENOENT') {
      throw error;
    }

    return null;
  }
}

/**
 * Перед повторным выбором версии проверяем сохранённые байты. Повреждение ELF
 * или снятый бит исполнения приводит к штатному повторному скачиванию.
 */
async function verifiedBinary(file, asset) {
  const stat = await lstat(file).catch(() => null);

  if (!stat?.isFile() || !(stat.mode & 0o111) || stat.size !== asset.size) {
    return false;
  }

  const hash = createHash('sha256');

  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }

  return hash.digest('hex') === asset.sha256;
}

async function executable(file) {
  const info = await lstat(file).catch(() => null);

  return info?.isFile() && (info.mode & 0o111) !== 0;
}

/**
 * Публикуем готовую квитанцию одним переименованием. Старая символическая
 * ссылка на месте квитанции не должна перенаправить запись в чужой файл.
 */
async function writeReceipt(file, content) {
  const temporary = `${file}.${randomBytes(6).toString('hex')}`;

  try {
    await writeFile(temporary, content, { mode: 0o644, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
