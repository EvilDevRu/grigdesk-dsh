/**
 * dsh открывает выбор поставщика. Остальные команды выбирают его по имени.
 * Служебные флаги и запуск ACP передаются непосредственно исполняемому файлу.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  dataHome, readCurrentElf, recordedDataHome, recordDataHome,
} from '../scripts/lib/layout.mjs';
import { installVersion, linkCommands } from '../scripts/lib/install.mjs';
import { describePlatform } from '../scripts/lib/platform.mjs';

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGPIPE: 13, SIGTERM: 15 };
export const packageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * `install` работает и без ELF: докачивает версию пакета после npm --ignore-scripts
 * или неудачной сети. Остальное — запуск действующего ELF с наследованием терминала.
 */
export async function launch(provider) {
  const args = process.argv.slice(2);

  if (args[0] === 'install') {
    return await install({ log: (line) => process.stderr.write(`${line}\n`) });
  }

  const elf = await readCurrentElf(await resolveHome());

  if (!elf) {
    process.stderr.write('DeepSeek Harness не установлен. Выполните:\n'
      + '  dsh install\n');

    return 1;
  }

  return await run(elf, forward(provider, args));
}

/**
 * Ставит версию этого пакета и связывает команды. Тег берётся из package.json:
 * npm-пакет и релиз ELF выходят под одной версией.
 * @param {{ log?: (line: string) => void, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
 */
export async function install({ log = () => {}, env = process.env, fetchImpl = fetch } = {}) {
  const platform = describePlatform();

  if (!platform.supported) {
    throw new Error(platform.reason);
  }

  const { version } = JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8'));

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version) || version.startsWith('0.0.0')) {
    throw new Error(`Версия пакета ${version} не опубликована: установите @grigdesk/dsh из npm`);
  }

  // Явное окружение важнее записанного при установке пути, тот — важнее умолчания:
  // повторный install и запуск находят одни и те же версии без повторения переменных.
  const home = await resolveHome(env);
  const installEnv = { ...env, GRIGDESK_DEEPSEEK_DATA_HOME: home };
  const binary = await installVersion({ tag: `v${version}`, platform, env: installEnv, log, fetchImpl });

  await recordDataHome(packageDirectory, home);

  // Локальная зависимость проекта не должна менять команды домашнего профиля.
  if (env.npm_lifecycle_event === 'postinstall' && env.npm_config_global !== 'true') {
    return 0;
  }

  const directory = await linkCommands({ packageDirectory, env, log }).catch((error) => {
    log(`Команды не созданы: ${error.message}`);
  });

  if (directory && !(env.PATH ?? '').split(path.delimiter).includes(directory)) {
    log(`Добавьте ${directory} в PATH или откройте новый терминал`);
  }

  log(`DSH ${version}: ${binary}`);

  return 0;
}

const ACCOUNT_COMMANDS = new Set(['login', 'logout']);
const CHAT_FLAGS = new Set([
  '-p', '--provider', '-C', '--cd', '-m', '--model', '--effort', '--mode', '--resume', '--last',
  '--glm-mode', '--qwen-service', '--add-dir', '--schedule', '--no-update-check', '-h',
]);

/**
 * Подставляем поставщика только для чата и входа без явного выбора.
 * У deepseek параметры GLM и Qwen могут выбрать поставщика через штатный парсер.
 * Служебные вызовы Harness, включая --profile acp, передаём напрямую.
 */
export function forward(provider, args) {
  const [first] = args;

  if (ACCOUNT_COMMANDS.has(first)) {
    return provider && args.length === 1 ? [first, provider] : args;
  }

  if (first && first !== 'chat' && !CHAT_FLAGS.has(first.split('=')[0]) && !/^-[pCm]./u.test(first)) {
    return args;
  }

  const flags = first === 'chat' ? args.slice(1) : args;
  const selected = flags.some((arg) => arg.startsWith('-p') || /^--provider(?:=|$)/u.test(arg)
    || provider === 'deepseek' && /^--(?:glm-mode|qwen-service)(?:=|$)/u.test(arg));

  return provider && !selected ? ['chat', '-p', provider, ...flags] : ['chat', ...flags];
}

async function resolveHome(env = process.env) {
  return env.GRIGDESK_DEEPSEEK_DATA_HOME ?? await recordedDataHome(packageDirectory) ?? dataHome(env);
}

async function run(command, args) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env: process.env });

    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(signal ? 128 + (SIGNALS[signal] ?? 0) : code ?? 1));
  });
}
