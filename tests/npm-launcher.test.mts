import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  dataHome, DEFAULT_DOWNLOAD_BASE, downloadBase, readCurrentElf, recordedDataHome, recordDataHome,
} from '../npm/scripts/lib/layout.mjs';
import { COMMANDS, installVersion, linkCommands } from '../npm/scripts/lib/install.mjs';
import { describePlatform } from '../npm/scripts/lib/platform.mjs';
import { forward, install } from '../npm/bin/launcher.mjs';
import { applyCommands, planCommands } from '../lib/node/harnessCommands.ts';
import { parseChatOptions } from '../src/launcher/chatProfile.ts';
import {
  isPrereleaseVersion, NPM_DOWNLOAD_BASE, NPM_PACKAGE_FILES, npmVersionFromTag, stageNpmPackage,
} from '../scripts/npmPackage.mts';

const packageDirectory = fileURLToPath(new URL('../npm/', import.meta.url));
const run = promisify(execFile);

test('стадия npm-пакета получает версию тега, лицензию и только публикуемые файлы', async (t) => {
  const staging = path.join(os.tmpdir(), `dsh-npm-stage-${process.pid}`);

  t.after(async () => {
    await rm(staging, { recursive: true, force: true });
  });

  assert.equal(npmVersionFromTag('v1.2.3'), '1.2.3');
  assert.equal(npmVersionFromTag('v1.2.3-rc.1'), '1.2.3-rc.1');
  assert.throws(() => npmVersionFromTag('1.2.3'), /vX\.Y\.Z/u);
  assert.equal(isPrereleaseVersion('1.2.3-rc.1'), true);
  assert.equal(isPrereleaseVersion('1.2.3'), false);
  // CLI и postinstall обязаны смотреть на один адрес релизов.
  assert.equal(NPM_DOWNLOAD_BASE, DEFAULT_DOWNLOAD_BASE);

  const staged = await stageNpmPackage({
    source: packageDirectory,
    staging,
    version: '1.2.3',
    license: fileURLToPath(new URL('../LICENSE', import.meta.url)),
  });

  assert.equal(staged.directory, staging);
  assert.equal(JSON.parse(await readFile(staged.packageJson, 'utf8')).version, '1.2.3');
  assert.deepEqual((await readdir(staging)).sort(), [...NPM_PACKAGE_FILES, 'LICENSE'].sort());
  const manifest = JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8'));

  assert.equal(manifest.version, '0.0.0-dev');

  assert.deepEqual(Object.keys(manifest.bin).sort(), COMMANDS.filter((command) => command !== 'qwen').sort());
  assert.equal(manifest.scripts.postinstall, 'node scripts/postinstall.mjs');
  for (const [command, entry] of Object.entries(manifest.bin) as [string, string][]) {
    const mode = (await lstat(path.join(packageDirectory, entry))).mode;

    assert.equal(mode & 0o111, 0o111, `${command} без exec-бита`);
  }

  // Корень данных записывается в пакет и читается без переменных окружения;
  // относительная или пустая запись не считается.
  assert.equal(await recordedDataHome(staging), null);
  await recordDataHome(staging, staging);
  assert.equal(await recordedDataHome(staging), staging);
  await writeFile(path.join(staging, 'scripts', 'data-home'), 'relative/path\n');
  assert.equal(await recordedDataHome(staging), null);

  // Checkout с 0.0.0-dev не притворяется опубликованной версией: install отказывает до сети.
  await assert.rejects(install({ env: { GRIGDESK_DEEPSEEK_DATA_HOME: staging }, fetchImpl: (() => {
    throw new Error('сеть не должна запрашиваться');
  }) as unknown as typeof fetch }), /не опубликована/u);
});

/**
 * Локальный релиз: manifest.json и ELF по счётчику запросов, чтобы доказать
 * отсутствие повторной загрузки уже установленной версии.
 */
async function fakeRelease(
  elf: Buffer, sha256 = createHash('sha256').update(elf).digest('hex'), file = 'dsh-linux-x64',
) {
  const requests: string[] = [];
  const manifest = {
    format: 1,
    tag: 'v1.2.3',
    assets: [{ file, sha256, size: elf.length }],
  };
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');

    if (request.url === '/v1.2.3/manifest.json') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(manifest));
    } else if (request.url === `/v1.2.3/${file}`) {
      response.end(elf);
    } else {
      response.statusCode = 404;
      response.end();
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();

  assert.ok(address && typeof address === 'object');

  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
    }),
  };
}

test('dsh предлагает выбор, именные команды выбирают поставщика, служебные флаги идут напрямую', () => {
  assert.deepEqual(forward(undefined, []), ['chat']);
  assert.deepEqual(forward(undefined, ['login']), ['login']);
  assert.deepEqual(forward('deepseek', []), ['chat', '-p', 'deepseek']);
  assert.deepEqual(forward('deepseek', ['login']), ['login', 'deepseek']);
  assert.deepEqual(forward('deepseek', ['-m', 'deepseek-flash']), ['chat', '-p', 'deepseek', '-m',
    'deepseek-flash']);
  assert.deepEqual(forward('deepseek', ['chat', '--provider=glm']), ['chat', '--provider=glm']);
  assert.deepEqual(forward('deepseek', ['--profile', 'acp']), ['--profile', 'acp']);
  assert.deepEqual(forward('deepseek', ['--cache-dir', '/data', '--verify', '--json']),
    ['--cache-dir', '/data', '--verify', '--json']);
  assert.deepEqual(forward('glm', []), ['chat', '-p', 'glm']);
  assert.deepEqual(forward('qwen', ['-m', 'qwen-plus', '--mode', 'read-only']),
    ['chat', '-p', 'qwen', '-m', 'qwen-plus', '--mode', 'read-only']);
  assert.deepEqual(forward('glm', ['chat', '-m', 'glm-5.3']), ['chat', '-p', 'glm', '-m', 'glm-5.3']);
  assert.deepEqual(forward('glm', ['chat', '-p', 'qwen']), ['chat', '-p', 'qwen']);
  assert.deepEqual(forward('glm', ['--version']), ['--version']);
  assert.deepEqual(forward('glm', ['login']), ['login', 'glm']);
  assert.deepEqual(forward('qwen', ['logout', '--all']), ['logout', '--all']);
  assert.deepEqual(forward('qwen', ['--runtime-info', '--json']), ['--runtime-info', '--json']);
  assert.equal(describePlatform('win32', 'x64').supported, false);
  assert.equal(describePlatform('linux', 'x64').asset, 'dsh-linux-x64');
  assert.throws(() => downloadBase({ GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: 'http://evil.example/x' }), /HTTPS/u);
  const loopback = { GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: 'http://127.0.0.1:9/' };

  assert.equal(downloadBase(loopback), 'http://127.0.0.1:9');
  assert.throws(() => dataHome({ GRIGDESK_DEEPSEEK_DATA_HOME: 'relative' }), /абсолютный/u);
});

for (const kind of ['npm', 'shell']) {
  test(`аргументы команд ${kind} разбирает штатный парсер чата`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-argv-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const directory = path.join(root, 'commands');
    const version = path.join(root, 'version');
    const target = path.join(version, 'deepseek');
    const env = {
      PATH: kind === 'npm' ? path.dirname(process.execPath) : directory,
      HOME: root,
      GRIGDESK_DEEPSEEK_DATA_HOME: root,
    };

    await mkdir(version);
    await symlink('version', path.join(root, 'current'));
    await writeFile(target, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)))\n`, {
      mode: 0o755,
    });
    assert.deepEqual(await applyCommands(await planCommands({
      directory, home: root, searchPath: directory,
    }, target)), []);

    /**
     * Запускаем точку входа как установленную команду и читаем argv получателя.
     * Для npm имя dsh разрешается через ссылку так же, как при установке пакета.
     */
    const invoke = async (name: string, args: string[]): Promise<string[]> => {
      const command = kind === 'npm' && name !== 'dsh'
        ? path.join(packageDirectory, 'bin', `${name}.mjs`)
        : path.join(directory, name);

      return JSON.parse((await run(command, args, { env })).stdout);
    };

    if (kind === 'npm') {
      await unlink(path.join(directory, 'dsh'));
      await symlink(path.join(packageDirectory, 'bin/deepseek.mjs'), path.join(directory, 'dsh'));
    }

    for (const [args, provider, forwarded] of [
      [[], 'deepseek', ['chat', '-p', 'deepseek']],
      [['chat', '--glm-mode', 'coding-plan'], 'glm', ['chat', '--glm-mode', 'coding-plan']],
      [['--glm-mode=coding-plan'], 'glm', ['chat', '--glm-mode=coding-plan']],
      [['chat', '--qwen-service', 'token-plan'], 'qwen', ['chat', '--qwen-service', 'token-plan']],
      [['--qwen-service=token-plan'], 'qwen', ['chat', '--qwen-service=token-plan']],
      [['chat', '-p', 'qwen', '--qwen-service=token-plan'], 'qwen',
        ['chat', '-p', 'qwen', '--qwen-service=token-plan']],
      [['chat', '--provider=glm', '--glm-mode=api'], 'glm', ['chat', '--provider=glm', '--glm-mode=api']],
      [['chat', '--provider', 'qwen'], 'qwen', ['chat', '--provider', 'qwen']],
    ] as const) {
      const actual = await invoke('deepseek', [...args]);

      assert.deepEqual(actual, forwarded);
      assert.equal(parseChatOptions(actual.slice(1)).provider, provider);
    }

    for (const [args, error] of [
      [['--glm-mode=api', '--qwen-service', 'token-plan'], /только одного поставщика/u],
      [['-p', 'deepseek', '--qwen-service=token-plan'], /применяется к Qwen/u],
      [['--provider=qwen', '--glm-mode=api'], /применяется к GLM/u],
    ] as const) {
      const actual = await invoke('deepseek', ['chat', ...args]);

      assert.deepEqual(actual, ['chat', ...args]);
      assert.throws(() => parseChatOptions(actual.slice(1)), error);
    }

    for (const provider of ['glm', 'qwen']) {
      const actual = await invoke(provider, []);

      assert.deepEqual(actual, ['chat', '-p', provider]);
      assert.equal(parseChatOptions(actual.slice(1)).provider, provider);
      assert.deepEqual(await invoke(provider, ['login']), ['login', provider]);
    }

    const namedConflict = await invoke('glm', ['chat', '--qwen-service=token-plan']);

    assert.throws(() => parseChatOptions(namedConflict.slice(1)), /применяется к Qwen/u);
    assert.deepEqual(await invoke('dsh', ['login']), ['login']);
    assert.deepEqual(await invoke('deepseek', ['login']), ['login', 'deepseek']);
    assert.deepEqual(await invoke('deepseek', ['--profile', 'acp']), ['--profile', 'acp']);
  });
}

test('installVersion скачивает проверенный ELF, переключает current и не качает повторно', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-npm-install-'));
  const elf = Buffer.concat([Buffer.from('#!/bin/sh\nexit 0\n'), randomBytes(4096)]);
  const release = await fakeRelease(elf);
  const env = {
    GRIGDESK_DEEPSEEK_DATA_HOME: root,
    GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: release.base,
  };
  const platform = describePlatform('linux', 'x64');
  const log = (line: string) => t.diagnostic(line);

  t.after(async () => {
    await release.close();
    await rm(root, { recursive: true, force: true });
  });

  const binary = await installVersion({ tag: 'v1.2.3', platform, env, log });

  assert.equal(binary, path.join(root, 'versions', 'v1.2.3', 'deepseek'));
  assert.deepEqual(await readFile(binary), elf);
  assert.equal((await lstat(binary)).mode & 0o111, 0o111);
  const partials = (await readdir(path.dirname(binary))).filter((name) => name.startsWith('.partial-'));

  assert.equal(partials.length, 0);
  assert.equal(await readlink(path.join(root, 'current')), 'versions/v1.2.3');
  assert.equal(await readCurrentElf(root), binary);
  assert.match(await readFile(path.join(path.dirname(binary), 'asset.json'), 'utf8'), /"tag": "v1.2.3"/u);
  assert.deepEqual(release.requests.sort(),
    ['/v1.2.3/dsh-linux-x64', '/v1.2.3/manifest.json']);

  // Повторная установка: manifest читается, ELF уже на месте — загрузки нет.
  await installVersion({ tag: 'v1.2.3', platform, env, log: () => {} });
  assert.equal(release.requests.filter((url) => url.endsWith('dsh-linux-x64')).length, 1);

  // Побитый ELF не выдаётся за установленный: receipt требует совпадения с manifest.
  await chmod(binary, 0o644);
  assert.equal(await readCurrentElf(root), null);
});

test('installVersion отвергает несовпавшую контрольную сумму и чужую ссылку current', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-npm-reject-'));
  const release = await fakeRelease(randomBytes(2048), '0'.repeat(64));
  const env = { GRIGDESK_DEEPSEEK_DATA_HOME: root, GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: release.base };
  const platform = describePlatform('linux', 'x64');

  t.after(async () => {
    await release.close();
    await rm(root, { recursive: true, force: true });
  });

  await assert.rejects(installVersion({ tag: 'v1.2.3', platform, env }), /Контрольная сумма/u);
  await assert.rejects(lstat(path.join(root, 'versions', 'v1.2.3', 'deepseek')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(path.join(root, 'versions', 'v1.2.3')), []);
  await assert.rejects(lstat(path.join(root, 'current')), { code: 'ENOENT' });

  // Обычный каталог с именем current — чужая запись, установщик её не перезаписывает.
  await mkdir(path.join(root, 'current'));
  const good = await fakeRelease(randomBytes(1024));
  await release.close();
  env.GRIGDESK_DEEPSEEK_DOWNLOAD_BASE = good.base;
  t.after(() => good.close());

  await assert.rejects(installVersion({ tag: 'v1.2.3', platform, env }),
    /занят обычным файлом или каталогом/u);
  assert.ok(await lstat(path.join(root, 'versions', 'v1.2.3', 'deepseek')));
  assert.ok((await lstat(path.join(root, 'current'))).isDirectory());
});

test('linkCommands связывает три команды с пакетом и не трогает чужой файл', async (t) => {
  const bin = await mkdtemp(path.join(os.tmpdir(), 'dsh-npm-bin-'));
  const env = { GRIGDESK_DEEPSEEK_BIN_DIR: bin, PATH: `/usr/bin:${bin}` };

  t.after(async () => {
    await rm(bin, { recursive: true, force: true });
  });

  const messages: string[] = [];
  await writeFile(path.join(bin, 'glm'), '#!/bin/sh\necho foreign\n');
  const directory = await linkCommands({ packageDirectory, env, log: (line) => messages.push(line) });

  assert.equal(directory, bin);
  assert.equal(await readlink(path.join(bin, 'deepseek')),
    path.join(packageDirectory, 'bin', 'deepseek.mjs'));
  assert.equal(await readlink(path.join(bin, 'qwen')), path.join(packageDirectory, 'bin', 'qwen.mjs'));
  assert.equal(await readFile(path.join(bin, 'glm'), 'utf8'), '#!/bin/sh\necho foreign\n');
  assert.ok(messages.some((line) => line.includes('glm') && line.includes('уже существует')));

  // Повторный запуск идемпотентен, ссылки не дублируются.
  await linkCommands({ packageDirectory, env, log: () => {} });
  assert.deepEqual((await readdir(bin)).sort(), ['deepseek', 'dsh', 'glm', 'qwen']);
});

/**
 * Настоящий npm создаёт ссылки по package.json, затем postinstall добавляет команды.
 * Изолируем PATH даже от Qwen Code рядом с Node разработчика.
 */
async function globalInstall(t: test.TestContext, existing: 'empty' | 'qwen-code' | 'other') {
  const platform = describePlatform();
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dsh-npm-global-')));
  const prefix = path.join(root, 'prefix');
  const globalBin = path.join(prefix, 'bin');
  const userBin = path.join(root, 'user-bin');
  const elf = Buffer.from('#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n');
  const release = await fakeRelease(elf, undefined, platform.asset);

  t.after(async () => {
    await release.close();
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(globalBin, { recursive: true });
  await symlink(process.execPath, path.join(globalBin, 'node'));

  if (existing === 'other') {
    await writeFile(path.join(globalBin, 'qwen'), '#!/bin/sh\necho qwen-code\n', { mode: 0o755 });
  } else if (existing === 'qwen-code') {
    const root = path.join(prefix, 'lib/node_modules/@qwen-code/qwen-code');
    const manifest = { name: '@qwen-code/qwen-code', bin: { qwen: 'cli-entry.js' }, version: '1.0.0' };

    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
    await writeFile(path.join(root, 'cli-entry.js'), '#!/bin/sh\necho original "$@"\n', { mode: 0o755 });
    await symlink('../lib/node_modules/@qwen-code/qwen-code/cli-entry.js', path.join(globalBin, 'qwen'));
  }

  const staged = await stageNpmPackage({
    source: packageDirectory,
    staging: path.join(root, 'stage'),
    version: '1.2.3',
    license: fileURLToPath(new URL('../LICENSE', import.meta.url)),
  });
  const env = {
    ...process.env,
    HOME: root,
    PATH: [globalBin, '/usr/bin', '/bin'].join(path.delimiter),
    GRIGDESK_DEEPSEEK_DATA_HOME: path.join(root, 'versions-data'),
    GRIGDESK_DEEPSEEK_BIN_DIR: existing === 'other' ? userBin : undefined,
    GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: release.base,
    npm_config_cache: path.join(root, 'npm-cache'),
  };
  const npm = path.join(path.dirname(process.execPath), 'npm');
  const { stdout: tarball } = await run(npm, ['pack', '--pack-destination', root], {
    cwd: staged.directory, env,
  });

  await run(npm, ['install', '-g', '--prefix', prefix, '--ignore-scripts=false', '--foreground-scripts',
    path.join(root, tarball.trim())], { env });

  return { env, userBin, npm, prefix };
}

const platform = describePlatform();
const skip = platform.supported ? false : platform.reason;

test('глобальная установка npm даёт четыре команды без ~/.local/bin в PATH', { skip }, async (t) => {
  const { env } = await globalInstall(t, 'empty');

  for (const command of COMMANDS) {
    const { stdout } = await run(command, [], { env });

    assert.deepEqual(JSON.parse(stdout), command === 'dsh' ? ['chat'] : ['chat', '-p', command]);
  }
});

test('npm сохраняет Qwen Code как qwen-code, после удаления DSH команда qwen снова запускает его',
  { skip }, async (t) => {
    const { env, npm, prefix } = await globalInstall(t, 'qwen-code');
    const qwen = async () => (await run('qwen', ['--last'], { env })).stdout.trim();

    assert.deepEqual(JSON.parse(await qwen()), ['chat', '-p', 'qwen', '--last']);
    assert.equal((await run('qwen-code', ['--last'], { env })).stdout.trim(), 'original --last');
    // При обновлении Qwen Code npm снова публикует свою ссылку qwen.
    const command = path.join(prefix, 'bin/qwen');

    await unlink(command);
    await symlink(await readlink(path.join(prefix, 'bin/qwen-code')), command);
    assert.equal(await qwen(), 'original --last');
    await run('dsh', ['install'], { env });
    assert.deepEqual(JSON.parse(await qwen()), ['chat', '-p', 'qwen', '--last']);
    await run(npm, ['uninstall', '-g', '--prefix', prefix, '@grigdesk/dsh'], { env });
    assert.equal(await qwen(), 'original --last');
  });

test('npm сохраняет посторонний qwen и добавляет остальные команды', { skip }, async (t) => {
  const { env, userBin } = await globalInstall(t, 'other');
  const commands = [
    { name: 'dsh', args: [], forwarded: ['chat'] },
    { name: 'deepseek', args: [], forwarded: ['chat', '-p', 'deepseek'] },
    { name: 'deepseek', args: ['--runtime-info'], forwarded: ['--runtime-info'] },
    { name: 'glm', args: [], forwarded: ['chat', '-p', 'glm'] },
    { name: 'dsh', args: ['chat', '-p', 'qwen'], forwarded: ['chat', '-p', 'qwen'] },
  ];
  const userPath = `${userBin}${path.delimiter}${env.PATH}`;

  for (const { name, args, forwarded } of commands) {
    for (const PATH of [env.PATH, userPath]) {
      const { stdout } = await run(name, args, { env: { ...env, PATH } });

      assert.deepEqual(JSON.parse(stdout), forwarded);
    }
  }

  assert.equal((await run('qwen', [], { env })).stdout.trim(), 'qwen-code');
  await assert.rejects(lstat(path.join(userBin, 'qwen')), { code: 'ENOENT' });
});
