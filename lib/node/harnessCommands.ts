import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

import { shellQuote } from '../core/shellQuote.ts';

export const COMMANDS = ['dsh', 'deepseek', 'glm', 'qwen'] as const;

export interface TerminalOptions {
  directory: string;
  home: string;
  searchPath: string;
}

interface Warning {
  code: string;
  message: string;
}

interface Command {
  file: string;
  body: string;
  link?: string;
  backup?: string;
  original?: string;
  home?: string;
  reuse?: boolean;
  receipt?: string;
  previousBody?: string;
  recordOnly?: boolean;
}

export interface CommandPlan {
  commands: Command[];
  warnings: Warning[];
  remove: boolean;
}

/**
 * Установленному серверу не нужен системный Node. Оболочка только передаёт argv
 * проверенному файлу, в том числе при пробелах и кавычках в каталоге установки.
 */
function launcher(target: string, name: string, backup?: string, npm = false, legacy = false): string {
  const lines = ['#!/bin/sh', '# GrigDesk DSH', `dsh=${shellQuote(target)}`];

  if (backup) {
    lines.push(`[ -x "$dsh" ] || exec ${shellQuote(backup)} "$@"`);
  }

  if (npm) {
    return [...lines, 'exec "$dsh" "$@"', ''].join('\n');
  }

  const provider = name === 'dsh' ? '' : name;
  const inferProvider = name === 'deepseek' && !legacy
    ? ['    --glm-mode|--glm-mode=*|--qwen-service|--qwen-service=*) provider= ;;']
    : [];

  return [...lines,
    `provider=${provider}`,
    'case "$1" in',
    '  login|logout)',
    '    if [ "$#" = 1 ] && [ -n "$provider" ]; then',
    '      exec "$dsh" "$1" "$provider"',
    '    fi',
    '    exec "$dsh" "$@"',
    '    ;;',
    '  chat) shift ;;',
    '  ""|-p*|-C*|-m*|-h|--provider*|--cd*|--model*|--mode*|--effort*|--resume*|--last) ;;',
    '  --glm-mode*|--qwen-service*|--add-dir*|--schedule|--no-update-check) ;;',
    '  *) exec "$dsh" "$@" ;;',
    'esac',
    'for arg do',
    '  case "$arg" in',
    '    -p*|--provider|--provider=*) provider= ;;',
    ...inferProvider,
    '  esac',
    'done',
    'if [ -n "$provider" ]; then',
    '  exec "$dsh" chat -p "$provider" "$@"',
    'fi',
    'exec "$dsh" chat "$@"',
    '',
  ].join('\n');
}

/**
 * В PATH проверяем только исполняемые файлы. Содержимое команды для определения
 * владельца никогда не запускаем, относительные папки не используем как цель записи.
 */
async function lookup(directories: string[], name: string, managed?: string): Promise<string | undefined> {
  for (const directory of directories) {
    const file = path.join(directory, name);
    const stat = await fs.stat(file).catch(() => null);

    if (stat?.isFile() && await fs.access(file, constants.X_OK).then(() => true, () => false)
      && (!managed || await fs.realpath(file) !== managed)) {
      return file;
    }
  }

  return undefined;
}

/**
 * Перенос разрешён только для собственной ссылки npm в пользовательском prefix.
 * Сверяем физические пути и точку bin.qwen из манифеста, не доверяя одному имени.
 */
async function qwenCodeLink(file: string, home: string): Promise<string | undefined> {
  const directory = path.dirname(file);
  const link = await fs.readlink(file);
  const prefix = path.dirname(directory);
  const root = path.join(prefix, 'lib/node_modules/@qwen-code/qwen-code');
  const uid = process.getuid?.();

  if (!path.isAbsolute(home) || !prefix.startsWith(path.resolve(home) + path.sep)
    || path.basename(directory) !== 'bin'
    || await fs.realpath(directory) !== directory || await fs.realpath(root) !== root
    || (await fs.lstat(directory)).uid !== uid || (await fs.lstat(file)).uid !== uid) {
    return;
  }

  const manifestFile = path.join(root, 'package.json');
  const manifestStat = await fs.lstat(manifestFile);

  if (!manifestStat.isFile() || manifestStat.uid !== uid) {
    return;
  }

  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  const entry = manifest.bin?.qwen;

  if (manifest.name !== '@qwen-code/qwen-code' || typeof entry !== 'string') {
    return;
  }

  const expected = path.resolve(root, entry);

  if (expected.startsWith(root + path.sep) && path.resolve(directory, link) === expected
    && await fs.realpath(file) === expected && (await fs.stat(expected)).isFile()
    && await fs.access(expected, constants.X_OK).then(() => true, () => false)) {
    return link;
  }
}

/**
 * При повторе и удалении принадлежность доказывает полное совпадение программы
 * с шаблоном конкретного target. Ссылку и обычный файл друг за друга не принимаем.
 */
async function matches(command: Command): Promise<boolean> {
  const stat = await fs.lstat(command.file);

  if (stat.uid !== process.getuid?.()) {
    return false;
  }

  if (command.link) {
    return stat.isSymbolicLink()
      && path.resolve(path.dirname(command.file), await fs.readlink(command.file)) === command.link;
  }

  return stat.isFile() && stat.size === Buffer.byteLength(command.body)
    && await fs.readFile(command.file, 'utf8') === command.body;
}

interface QwenMigration {
  file: string;
  original: string;
  reuse: boolean;
}

/**
 * Квитанция относится к одному физическому пути qwen и к конкретной установке ELF.
 * Отдельный файл на путь сохраняет прежние миграции при смене версии Node.
 */
function migrationKey(file: string): string {
  return createHash('sha256').update(file).digest('hex') + '.json';
}

/**
 * Квитанции читаем только из приватного каталога владельца без перехода по ссылкам.
 * Некорректная запись не может указать на произвольное имя команды при удалении.
 */
async function readMigration(receipt: string): Promise<QwenMigration> {
  await checkMigrationDirectory(path.dirname(receipt));

  const stat = await fs.lstat(receipt);

  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 16384) {
    throw new Error('Некорректная квитанция Qwen Code');
  }

  const { file, original, reuse } = JSON.parse(await fs.readFile(receipt, 'utf8'));

  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file
    || path.basename(file) !== 'qwen' || migrationKey(file) !== path.basename(receipt)
    || typeof original !== 'string' || !original || original.includes('\0') || file.includes('\0')
    || typeof reuse !== 'boolean') {
    throw new Error('Некорректная квитанция Qwen Code');
  }

  return {
    file,
    original,
    reuse,
  };
}

/**
 * Каталог квитанций принадлежит установщику. Ссылки и каталоги со сторонним
 * доступом не принимаем даже при совпадении ожидаемого имени.
 */
async function checkMigrationDirectory(directory: string): Promise<void> {
  const stat = await fs.lstat(directory);

  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0
    || await fs.realpath(directory) !== directory) {
    throw new Error('Некорректный каталог квитанций Qwen Code');
  }
}

/**
 * Запись публикуется до замены qwen. Сбой после rename оставляет путь известным,
 * а повторная установка использует уже записанную исходную ссылку.
 */
async function recordMigration(receipt: string, migration: QwenMigration, replacing = false): Promise<void> {
  const directory = path.dirname(receipt);

  await fs.mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  await checkMigrationDirectory(directory);

  const temporary = path.join(directory, randomUUID());

  await fs.writeFile(temporary, JSON.stringify(migration), { flag: 'wx', mode: 0o600 });

  try {
    await fs.link(temporary, receipt).catch(async (error) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }

      const saved = await readMigration(receipt);

      if (saved.file !== migration.file || saved.original !== migration.original) {
        throw new Error('Исходная ссылка Qwen Code изменилась');
      }
      if (saved.reuse !== migration.reuse) {
        if (!replacing) {
          throw new Error('Принадлежность ссылки qwen-code изменилась');
        }

        await fs.rename(temporary, receipt);
      }
    });
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/**
 * Оба варианта обёртки имеют фиксированное содержимое. Во втором случае резерв
 * существовал до этой установки и остаётся после восстановления команды qwen.
 */
async function installedQwen(command: Command): Promise<Command | null> {
  if (await matches(command).catch(() => false)) {
    return command;
  }

  const reused = {
    ...command,
    body: command.body + '# Сохранить существующую ссылку qwen-code\n',
    reuse: true,
  };

  return await matches(reused).catch(() => false) ? reused : null;
}

/**
 * При удалении PATH может уже не содержать npm prefix. Каждую квитанцию
 * сверяем с точным шаблоном установленного ELF и живой ссылкой пакета.
 */
async function recordedRestores(directory: string, home: string, target: string, plan: CommandPlan) {
  const recorded = new Set<string>();

  try {
    await checkMigrationDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }

    return recorded;
  }

  const entries = await fs.readdir(directory);

  for (const entry of entries.filter((name) => /^[\da-f]{64}\.json$/u.test(name))) {
    try {
      const receipt = path.join(directory, entry);
      const { file, original, reuse } = await readMigration(receipt);
      const backup = path.join(path.dirname(file), 'qwen-code');

      recorded.add(file);

      const command = await installedQwen({
        file,
        body: launcher(target, 'qwen', backup),
        backup,
        home,
        original,
        receipt,
      });

      if (command && Boolean(command.reuse) === reuse
        && await qwenCodeLink(backup, home).catch(() => null) === original) {
        plan.commands.push(command);
      } else {
        plan.warnings.push(failed('qwen'));
      }
    } catch {
      plan.warnings.push(failed('qwen'));
    }
  }

  return recorded;
}

const conflict = (name: string): Warning => ({
  code: 'terminal_command_conflict',
  message: `Команда ${name} уже существует. Чужой файл сохранён.`,
});

const failed = (name: string): Warning => ({
  code: 'terminal_setup_required',
  message: `Не удалось настроить команду ${name}. Проверьте права и PATH.`,
});

/**
 * Подготовка ничего не создаёт. Перенос qwen всегда остаётся в каталоге npm,
 * чтобы относительная ссылка qwen-code продолжала работать после обновления пакета.
 */
export async function planCommands(
  options: TerminalOptions, target: string, remove = false, npm = false,
): Promise<CommandPlan> {
  const { directory, home, searchPath } = options;
  const directories = [...new Set(searchPath.split(path.delimiter).filter(path.isAbsolute))];
  const commands: Command[] = [];
  const warnings: Warning[] = [];
  const plan = {
    commands,
    warnings,
    remove,
  };

  if (!path.isAbsolute(directory) || path.resolve(directory) === '/' || !path.isAbsolute(target)) {
    warnings.push(failed('dsh'));

    return plan;
  }

  const targetDir = await fs.realpath(path.dirname(target)).catch(() => path.dirname(target));
  const receiptDir = path.join(targetDir, path.basename(target) + '.grigdesk-dsh-commands');
  const managedTarget = !npm && (await fs.lstat(target).catch(() => null))?.isFile()
    ? await fs.realpath(target).catch(() => undefined) : undefined;
  const recorded = remove && !npm
    ? await recordedRestores(receiptDir, home, target, plan).catch(() => {
      warnings.push(failed('qwen'));

      return new Set<string>();
    })
    : new Set<string>();

  for (const name of COMMANDS) {
    try {
      const file = path.join(directory, name);
      const entry = name === 'dsh' ? 'deepseek' : name;
      const link = npm ? path.join(target, 'bin', `${entry}.mjs`) : undefined;
      const command = {
        file,
        link,
        body: launcher(target, name),
      };
      const managed = link ? await fs.realpath(link).catch(() => link)
        : name === 'deepseek' ? managedTarget : undefined;
      const found = await lookup(directories, name, managed);
      const local = await fs.lstat(file).catch(() => null);

      if (local && await matches(command)) {
        if (remove) {
          commands.push(command);
        }

        continue;
      }

      if (!npm && name === 'deepseek' && local) {
        const previousBody = launcher(target, name, undefined, false, true);

        if (await matches({ file, body: previousBody })) {
          commands.push(remove ? { ...command, body: previousBody } : { ...command, previousBody });

          continue;
        }

        if (local.isFile() && managedTarget && await fs.realpath(file) === managedTarget) {
          if (!remove && found) {
            warnings.push(conflict(name));
          }

          continue;
        }
      }

      if (name === 'qwen' && (found || local) && !recorded.has(found ?? file)) {
        const current = found ?? file;
        const backup = path.join(path.dirname(current), 'qwen-code');
        const body = launcher(link ?? target, name, backup, npm);
        const replacement = {
          file: current,
          body,
          backup,
          home,
          receipt: npm ? undefined : path.join(receiptDir, migrationKey(current)),
        };

        // Обновление Qwen Code через npm восстанавливает qwen рядом с qwen-code.
        // Отмечаем в самой команде, что существовавшая ссылка не принадлежит этой установке.
        const reused = {
          ...replacement,
          body: body + '# Сохранить существующую ссылку qwen-code\n',
          reuse: true,
        };
        const installed = await installedQwen(replacement);

        if (installed) {
          // При отказе проверки квитанции удаление через PATH не должно обходить
          // записанную исходную ссылку. Здесь восстанавливаем только прежние установки.
          if (remove && installed.receipt && await fs.lstat(installed.receipt).catch(() => null)) {
            continue;
          }

          const original = await qwenCodeLink(backup, home).catch(() => undefined);

          if (!original) {
            warnings.push(conflict('qwen-code'));
          } else if (remove) {
            commands.push({
              ...installed,
              original,
              receipt: undefined,
            });
          } else if (installed.receipt) {
            commands.push({
              ...installed,
              original,
              recordOnly: true,
            });
          }

          continue;
        }

        // При явном отдельном каталоге команд не выходим из него ради смены qwen.
        const allowed = current === file || directory === path.join(home, '.local/bin');
        const original = allowed ? await qwenCodeLink(current, home).catch(() => undefined) : undefined;

        if (!remove && original && (!local || current === file)) {
          const existing = await lookup(directories, 'qwen-code');

          if (!existing && !await fs.lstat(backup).catch(() => null)) {
            commands.push({ ...replacement, original });
          } else if (existing === backup && await qwenCodeLink(backup, home).catch(() => null) === original) {
            commands.push({ ...reused, original });
          } else {
            warnings.push(conflict('qwen-code'));
          }

          continue;
        }
      }

      if (!remove) {
        if (local || found) {
          warnings.push(conflict(name));
        } else {
          commands.push(command);
        }
      }
    } catch {
      warnings.push(failed(name));
    }
  }

  if (!remove && !directories.includes(directory)) {
    warnings.push({
      code: 'terminal_setup_required',
      message: `Добавьте каталог ${directory} в PATH и откройте новый терминал.`,
    });
  }

  return plan;
}

/**
 * Готовая команда появляется целиком. Для свободного имени link исключает
 * перезапись, а при переносе npm сначала сохраняем исходную ссылку под новым именем.
 */
async function publish(command: Command): Promise<void> {
  const { file, link, body, backup, original, home, receipt, previousBody, recordOnly } = command;
  const directory = path.dirname(file);

  if (recordOnly && backup && home && original && receipt) {
    if (!await matches(command) || await qwenCodeLink(backup, home) !== original) {
      throw new Error('Команда Qwen Code изменилась');
    }

    await recordMigration(receipt, {
      file,
      original,
      reuse: Boolean(command.reuse),
    });

    return;
  }

  await fs.mkdir(directory, { recursive: true, mode: 0o755 });

  if (link) {
    await fs.symlink(link, file);

    return;
  }

  const temporary = path.join(directory, `.grigdesk-dsh-${randomUUID()}`);

  await fs.writeFile(temporary, body, { flag: 'wx', mode: 0o755 });

  try {
    if (previousBody) {
      if (!await matches({ file, body: previousBody })) {
        throw new Error('Команда Harness изменилась');
      }

      await fs.rename(temporary, file);

      return;
    }

    if (!backup || !original) {
      await fs.link(temporary, file);

      return;
    }

    if (!home || await qwenCodeLink(file, home) !== original) {
      throw new Error('Ссылка Qwen Code изменилась');
    }

    if (command.reuse) {
      if (await qwenCodeLink(backup, home) !== original) {
        throw new Error('Ссылка qwen-code изменилась');
      }

      if (receipt) {
        await recordMigration(receipt, {
          file,
          original,
          reuse: true,
        }, true);
      }
      if (await qwenCodeLink(file, home) !== original || await qwenCodeLink(backup, home) !== original) {
        throw new Error('Ссылка Qwen Code изменилась');
      }

      await fs.rename(temporary, file);

      return;
    }

    await fs.link(file, backup);

    const before = await fs.lstat(backup);

    try {
      if (receipt) {
        await recordMigration(receipt, {
          file,
          original,
          reuse: false,
        }, true);
      }

      const current = await fs.lstat(file);
      const saved = await fs.lstat(backup);

      if (before.ino !== current.ino || before.dev !== current.dev
        || before.ino !== saved.ino || before.dev !== saved.dev
        || await qwenCodeLink(backup, home) !== original) {
        throw new Error('Ссылка Qwen Code изменилась');
      }

      await fs.rename(temporary, file);
    } catch (error) {
      const saved = await fs.lstat(backup).catch(() => null);

      if (saved?.ino === before.ino && saved.dev === before.dev) {
        await fs.unlink(backup);
      }

      throw error;
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/**
 * При удалении возвращаем исходную ссылку npm. Если до установки обе команды
 * вели на один пакет, восстанавливаем вторую ссылку без удаления первой.
 */
async function removeCommand(command: Command): Promise<void> {
  const { file, backup, original, home, receipt } = command;

  if (!backup) {
    if (await matches(command)) {
      await fs.unlink(file);
    }

    return;
  }

  if (receipt) {
    const saved = await readMigration(receipt);

    if (saved.file !== file || saved.original !== original || saved.reuse !== Boolean(command.reuse)) {
      throw new Error('Квитанция Qwen Code изменилась');
    }
  }

  if (!home || !original || await qwenCodeLink(backup, home) !== original || !await matches(command)) {
    throw new Error('Команда или резервная ссылка Qwen Code изменилась');
  }

  if (!command.reuse) {
    await fs.rename(backup, file);
  } else {
    const temporary = path.join(path.dirname(file), `.grigdesk-dsh-${randomUUID()}`);

    await fs.symlink(original, temporary);

    try {
      if (await qwenCodeLink(backup, home) !== original || !await matches(command)) {
        throw new Error('Команда или резервная ссылка Qwen Code изменилась');
      }

      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  if (receipt) {
    await fs.unlink(receipt);
  }
}

/**
 * Установка CLI вторична по отношению к публикации Harness. Отказ в одной
 * команде не прячет остальные и возвращается отдельным предупреждением.
 */
export async function applyCommands(plan: CommandPlan): Promise<Warning[]> {
  const warnings = [...plan.warnings];

  for (const command of plan.commands) {
    try {
      if (plan.remove) {
        await removeCommand(command);
      } else {
        await publish(command);
      }
    } catch {
      warnings.push(failed(path.basename(command.file)));
    }
  }

  return warnings;
}
