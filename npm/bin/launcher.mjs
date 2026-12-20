/**
 * dsh открывает чат с выбором поставщика; `-p` задаёт его явно.
 * Служебные вызовы Harness передаются исполняемому файлу как есть.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  currentLink, dataHome, readCurrentElf, recordedDataHome, recordDataHome, removeLegacyLinks,
} from '../scripts/lib/layout.mjs';
import {
  installedVersions, installVersion, removeInstallation, switchCurrent,
} from '../scripts/lib/install.mjs';
import { describePlatform } from '../scripts/lib/platform.mjs';

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGPIPE: 13, SIGTERM: 15 };
export const packageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * `install` работает и без ELF: докачивает версию пакета после npm --ignore-scripts
 * или неудачной сети. Остальное — запуск действующего ELF с наследованием терминала.
 */
export async function launch() {
  const args = process.argv.slice(2);

  const log = (line) => process.stderr.write(`${line}\n`);

  if (args[0] === 'install') {
    const result = await install({ log });

    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }

    return 0;
  }
  if (args[0] === 'status' && args[1] === '--json') {
    process.stdout.write(`${JSON.stringify(await status(process.env))}\n`);

    return 0;
  }
  if (args[0] === 'remove') {
    const usage = 'Использование: dsh remove [--json]\n';

    if (args.length === 2 && ['--help', '-h'].includes(args[1])) {
      process.stdout.write(usage);

      return 0;
    }
    if (args.length > 2 || (args.length === 2 && args[1] !== '--json')) {
      process.stderr.write(usage);

      return 2;
    }

    await removeInstallation(await resolveHome());

    if (args[1] === '--json') {
      process.stdout.write(`${JSON.stringify({ warnings: [] })}\n`);
    }

    return 0;
  }

  const elf = await readCurrentElf(await resolveHome());

  if (!elf) {
    process.stderr.write('DeepSeek Harness не установлен. Выполните:\n'
      + '  dsh install\n');

    return 1;
  }

  return await run(elf, forward(args));
}

/**
 * Ставит версию этого пакета. Тег берётся из package.json: npm-пакет и релиз ELF
 * выходят под одной версией. Команды терминала создаёт сам npm по полю `bin`.
 * @param {{ log?: (line: string) => void, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
 */
export async function install({ log = () => {}, env = process.env, fetchImpl = fetch } = {}) {
  const platform = describePlatform();

  if (!platform.supported) {
    throw new Error(platform.reason);
  }

  const version = await packageVersion();

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version) || version.startsWith('0.0.0')) {
    throw new Error(`Версия пакета ${version} не опубликована: установите @grigdesk/dsh из npm`);
  }

  // Явное окружение важнее записанного при установке пути, тот — важнее умолчания:
  // повторный install и запуск находят одни и те же версии без повторения переменных.
  const home = await resolveHome(env);
  const installEnv = { ...env, GRIGDESK_DEEPSEEK_DATA_HOME: home };
  const tag = `v${version}`;
  const stage = env.GRIGDESK_DSH_STAGE;
  const approved = env.GRIGDESK_DSH_APPROVED_SHA256;
  const preparing = stage !== undefined && approved === undefined;
  const binary = await installVersion({
    tag, platform, env: installEnv, log, fetchImpl, activate: false, stage, approved,
  });

  // Все чтения для ответа и запись пути предшествуют смене рабочей версии.
  const result = await status(installEnv);

  await recordDataHome(packageDirectory, home);
  log(`DSH ${version}: ${binary}`);

  if (preparing) {
    return result;
  }

  await removeLegacyLinks(packageDirectory, env);
  await switchCurrent(home, tag);

  return { ...result, binary: path.join(currentLink(home), 'deepseek') };
}

async function packageVersion() {
  const { version } = JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8'));

  return version;
}

/**
 * Отчёт читается без сети и без изменения ссылок. Форма — контракт grigdeskDshProtocol 2.
 */
async function status(env) {
  const home = await resolveHome(env);
  const current = await readCurrentElf(home);

  return {
    version: await packageVersion(),
    binary: current ? path.join(currentLink(home), 'deepseek') : null,
    dataHome: home,
    installedVersions: await installedVersions(home),
    warnings: [],
  };
}

const ACCOUNT_COMMANDS = new Set(['login', 'logout']);
const CHAT_FLAGS = new Set([
  '-p', '--provider', '-C', '--cd', '-m', '--model', '--effort', '--mode', '--resume', '--last',
  '--glm-mode', '--qwen-service', '--add-dir', '--schedule', '--no-update-check', '-h',
]);

/**
 * Без явного `chat` подставляем его перед chat-флагами, чтобы `dsh -m model`
 * открывал чат. Поставщик выбирает сам ELF: меню, `-p` или `--glm-mode`/`--qwen-service`.
 * Служебные вызовы — login/logout, `--version`, `--profile acp`, `--runtime-info` —
 * уходят напрямую.
 */
export function forward(args) {
  const [first] = args;

  if (ACCOUNT_COMMANDS.has(first)) {
    return args;
  }

  if (first && first !== 'chat' && !CHAT_FLAGS.has(first.split('=')[0]) && !/^-[pCm]./u.test(first)) {
    return args;
  }

  return first === 'chat' ? args : ['chat', ...args];
}

/**
 * Все команды используют одинаковую проверку явного пути. Иначе удаление
 * с относительным значением затронет каталог проекта, из которого вызван dsh.
 */
async function resolveHome(env = process.env) {
  if (env.GRIGDESK_DEEPSEEK_DATA_HOME !== undefined) {
    return dataHome(env);
  }

  return await recordedDataHome(packageDirectory) ?? dataHome(env);
}

async function run(command, args) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env: process.env });

    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(signal ? 128 + (SIGNALS[signal] ?? 0) : code ?? 1));
  });
}
