import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile,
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
import { installVersion } from '../npm/scripts/lib/install.mjs';
import { describePlatform } from '../npm/scripts/lib/platform.mjs';
import { forward, install } from '../npm/bin/launcher.mjs';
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
  assert.equal(manifest.grigdeskDshProtocol, 2);
  assert.deepEqual(Object.keys(manifest.bin), ['dsh']);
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

    const match = /^(\/v1\.2\.[34])\/(.+)$/u.exec(request.url ?? '');
    const fileName = match?.[2];

    if (fileName === 'manifest.json') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ ...manifest, tag: match?.[1]?.slice(1) }));
    } else if (fileName === file) {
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

test('dsh подставляет chat перед флагами чата, служебные вызовы уходят напрямую', () => {
  assert.deepEqual(forward([]), ['chat']);
  assert.deepEqual(forward(['login']), ['login']);
  assert.deepEqual(forward(['login', 'qwen']), ['login', 'qwen']);
  assert.deepEqual(forward(['logout', '--all']), ['logout', '--all']);
  assert.deepEqual(forward(['-m', 'deepseek-flash']), ['chat', '-m', 'deepseek-flash']);
  assert.deepEqual(forward(['-p', 'glm']), ['chat', '-p', 'glm']);
  assert.deepEqual(forward(['chat', '--provider=glm']), ['chat', '--provider=glm']);
  assert.deepEqual(forward(['--glm-mode=coding-plan']), ['chat', '--glm-mode=coding-plan']);
  assert.deepEqual(forward(['--qwen-service=token-plan']), ['chat', '--qwen-service=token-plan']);
  assert.deepEqual(forward(['--profile', 'acp']), ['--profile', 'acp']);
  assert.deepEqual(forward(['--cache-dir', '/data', '--verify', '--json']),
    ['--cache-dir', '/data', '--verify', '--json']);
  assert.deepEqual(forward(['--version']), ['--version']);
  assert.deepEqual(forward(['--runtime-info', '--json']), ['--runtime-info', '--json']);
  assert.equal(describePlatform('win32', 'x64').supported, false);
  assert.equal(describePlatform('linux', 'x64').asset, 'dsh-linux-x64');
  assert.throws(() => downloadBase({ GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: 'http://evil.example/x' }), /HTTPS/u);
  const loopback = { GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: 'http://127.0.0.1:9/' };

  assert.equal(downloadBase(loopback), 'http://127.0.0.1:9');
  assert.throws(() => dataHome({ GRIGDESK_DEEPSEEK_DATA_HOME: 'relative' }), /абсолютный/u);
});

test('аргументы dsh разбирает штатный парсер чата', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-argv-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const directory = path.join(root, 'commands');
  const version = path.join(root, 'version');
  const target = path.join(version, 'deepseek');
  const env = {
    PATH: path.dirname(process.execPath),
    HOME: root,
    GRIGDESK_DEEPSEEK_DATA_HOME: root,
  };

  await mkdir(version);
  await symlink('version', path.join(root, 'current'));
  await writeFile(target, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)))\n`, {
    mode: 0o755,
  });

  // npm связывает dsh с bin/dsh.mjs; запускаем через ссылку, как из терминала.
  await mkdir(directory);
  await symlink(path.join(packageDirectory, 'bin/dsh.mjs'), path.join(directory, 'dsh'));

  const invoke = async (...args: string[]): Promise<string[]> =>
    JSON.parse((await run(path.join(directory, 'dsh'), args, { env })).stdout);

  assert.deepEqual(await invoke(), ['chat']);

  for (const [args, provider, forwarded] of [
    [['chat', '--glm-mode', 'coding-plan'], 'glm', ['chat', '--glm-mode', 'coding-plan']],
    [['--glm-mode=coding-plan'], 'glm', ['chat', '--glm-mode=coding-plan']],
    [['chat', '--qwen-service', 'token-plan'], 'qwen', ['chat', '--qwen-service', 'token-plan']],
    [['--qwen-service=token-plan'], 'qwen', ['chat', '--qwen-service=token-plan']],
    [['chat', '-p', 'qwen', '--qwen-service=token-plan'], 'qwen',
      ['chat', '-p', 'qwen', '--qwen-service=token-plan']],
    [['chat', '--provider=glm', '--glm-mode=api'], 'glm', ['chat', '--provider=glm', '--glm-mode=api']],
    [['chat', '--provider', 'qwen'], 'qwen', ['chat', '--provider', 'qwen']],
  ] as const) {
    const actual = await invoke(...args);

    assert.deepEqual(actual, forwarded);
    assert.equal(parseChatOptions(actual.slice(1)).provider, provider);
  }

  for (const [args, error] of [
    [['--glm-mode=api', '--qwen-service', 'token-plan'], /только одного поставщика/u],
    [['-p', 'deepseek', '--qwen-service=token-plan'], /применяется к Qwen/u],
    [['--provider=qwen', '--glm-mode=api'], /применяется к GLM/u],
  ] as const) {
    const actual = await invoke('chat', ...args);

    assert.deepEqual(actual, ['chat', ...args]);
    assert.throws(() => parseChatOptions(actual.slice(1)), error);
  }

  assert.deepEqual(await invoke('login'), ['login']);
  assert.deepEqual(await invoke('login', 'qwen'), ['login', 'qwen']);
  assert.deepEqual(await invoke('--profile', 'acp'), ['--profile', 'acp']);
});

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

  // Подмена байта сохраняет размер, права и квитанцию. Только проверка самих байтов ловит её.
  const changed = Buffer.from(elf);

  changed[0] = 0;
  await writeFile(binary, changed);
  await installVersion({ tag: 'v1.2.3', platform, env });
  assert.equal(release.requests.filter((url) => url.endsWith('dsh-linux-x64')).length, 2);
  assert.deepEqual(await readFile(binary), elf);

  // Снятый бит исполнения запрещает запуск.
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

/**
 * Настоящий npm создаёт ссылки по package.json, затем postinstall докачивает ELF.
 * PATH изолирован от системных команд разработчика.
 */
async function globalInstall(t: test.TestContext) {
  const platform = describePlatform();
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dsh-npm-global-')));
  const prefix = path.join(root, 'prefix');
  const globalBin = path.join(prefix, 'bin');
  const elf = Buffer.from('#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n');
  const release = await fakeRelease(elf, undefined, platform.asset);

  t.after(async () => {
    await release.close();
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(globalBin, { recursive: true });
  await symlink(process.execPath, path.join(globalBin, 'node'));

  const env = {
    ...process.env,
    HOME: root,
    PATH: [globalBin, '/usr/bin', '/bin'].join(path.delimiter),
    GRIGDESK_DEEPSEEK_DATA_HOME: path.join(root, 'versions-data'),
    GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: release.base,
    npm_config_cache: path.join(root, 'npm-cache'),
  };
  const npm = path.join(path.dirname(process.execPath), 'npm');
  /**
   * Каждая установка использует отдельный tarball того же пакета.
   * Обновление проверяется через обычный глобальный npm.
   */
  async function put(version: string, extra: NodeJS.ProcessEnv = {}) {
    const staged = await stageNpmPackage({
      source: packageDirectory,
      staging: path.join(root, `stage-${version}`),
      version,
      license: fileURLToPath(new URL('../LICENSE', import.meta.url)),
    });
    const { stdout: tarball } = await run(npm, ['pack', '--pack-destination', root], {
      cwd: staged.directory, env,
    });

    await run(npm, ['install', '-g', '--prefix', prefix, '--ignore-scripts=false', '--foreground-scripts',
      path.join(root, tarball.trim())], { env: { ...env, ...extra } });
  }

  await put('1.2.3');

  return { env, npm, prefix, release, put };
}

const platform = describePlatform();

test('глобальная установка npm даёт одну команду dsh', async (t) => {
  const { env } = await globalInstall(t);
  const { stdout } = await run('dsh', [], { env });

  assert.deepEqual(JSON.parse(stdout), ['chat']);
  await assert.rejects(run('deepseek', [], { env }), { code: 'ENOENT' });
  await assert.rejects(run('glm', [], { env }), { code: 'ENOENT' });
});

test('install --json сообщает об ELF без повторной загрузки, remove чистит версии идемпотентно',
  async (t) => {
    const { env, release } = await globalInstall(t);
    const { stdout } = await run('dsh', ['install', '--json'], { env });
    const result = JSON.parse(stdout);

    assert.equal(stdout.trim().split('\n').length, 1);
    assert.equal(result.version, '1.2.3');
    assert.equal(result.dataHome, env.GRIGDESK_DEEPSEEK_DATA_HOME);
    assert.equal(result.binary, path.join(result.dataHome, 'current/deepseek'));
    assert.deepEqual(result.installedVersions, ['v1.2.3']);
    assert.deepEqual(result.warnings, []);
    assert.equal(release.requests.filter((url) => url.endsWith(platform.asset)).length, 1);
    assert.equal(JSON.parse((await run('dsh', ['status', '--json'], { env })).stdout).binary, result.binary);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { stdout: removed } = await run('dsh', ['remove', '--json'], { env });

      assert.deepEqual(JSON.parse(removed), { warnings: [] });
    }

    await assert.rejects(lstat(path.join(env.GRIGDESK_DEEPSEEK_DATA_HOME, 'versions')), { code: 'ENOENT' });
    await assert.rejects(lstat(path.join(env.GRIGDESK_DEEPSEEK_DATA_HOME, 'current')), { code: 'ENOENT' });
  });

test('обновление меняет цель current и сохраняет путь binary из JSON', async (t) => {
  const { env, put } = await globalInstall(t);
  const before = JSON.parse((await run('dsh', ['status', '--json'], { env })).stdout);

  assert.equal(await realpath(before.binary), path.join(before.dataHome, 'versions/v1.2.3/deepseek'));
  await put('1.2.4');

  const after = JSON.parse((await run('dsh', ['status', '--json'], { env })).stdout);

  assert.equal(after.binary, before.binary);
  assert.equal(await realpath(after.binary), path.join(after.dataHome, 'versions/v1.2.4/deepseek'));
  assert.deepEqual(after.installedVersions, ['v1.2.3', 'v1.2.4']);
});

test('install --json при отказах HTTP и проверки SHA выходит с кодом 1 и без stdout', async (t) => {
  const { env, release } = await globalInstall(t);
  const corrupt = await fakeRelease(Buffer.from('not the expected ELF'), '0'.repeat(64), platform.asset);

  t.after(() => corrupt.close());

  for (const [base, reason] of [[`${release.base}/missing`, /HTTP 404/u],
    [corrupt.base, /Контрольная сумма/u]] as const) {
    await assert.rejects(run('dsh', ['install', '--json'], {
      env: { ...env, GRIGDESK_DEEPSEEK_DOWNLOAD_BASE: base },
    }), {
      code: 1,
      stdout: '',
      stderr: reason,
    });
  }
});

test('ошибка удаления ELF выходит с кодом 1 и сохраняет версию для повторной попытки', async (t) => {
  const { env } = await globalInstall(t);
  const directory = path.join(env.GRIGDESK_DEEPSEEK_DATA_HOME, 'versions/v1.2.3');

  await chmod(directory, 0o500);

  try {
    await assert.rejects(run('dsh', ['remove', '--json'], { env }), {
      code: 1,
      stdout: '',
      stderr: /EACCES/u,
    });

    assert.equal(await readCurrentElf(env.GRIGDESK_DEEPSEEK_DATA_HOME), path.join(directory, 'deepseek'));
  } finally {
    await chmod(directory, 0o755);
  }
});

test('remove разбирает запрос справки и ошибочные аргументы до удаления', async (t) => {
  const { env } = await globalInstall(t);
  const home = env.GRIGDESK_DEEPSEEK_DATA_HOME;
  const before = await readCurrentElf(home);

  assert.ok(before);

  for (const flag of ['--help', '-h']) {
    assert.match((await run('dsh', ['remove', flag], { env })).stdout, /dsh remove/u);
  }

  for (const args of [['--dry-run'], ['--jsno'], ['--json', '--help'], ['v1.2.3']]) {
    await assert.rejects(run('dsh', ['remove', ...args], { env }), { code: 2, stdout: '' });
  }

  assert.equal(await readCurrentElf(home), before);
  await run('dsh', ['remove'], { env });
  assert.equal(await readCurrentElf(home), null);
});

test('status и remove не принимают относительный, пустой и корневой пути', async (t) => {
  const { env } = await globalInstall(t);
  const home = env.GRIGDESK_DEEPSEEK_DATA_HOME;
  const before = await readCurrentElf(home);

  assert.ok(before);

  for (const value of [path.basename(home), '', '/', '/tmp/..']) {
    const options = { cwd: env.HOME, env: { ...env, GRIGDESK_DEEPSEEK_DATA_HOME: value } };

    for (const command of ['status', 'remove']) {
      await assert.rejects(run('dsh', [command, '--json'], options), {
        code: 1, stdout: '', stderr: /абсолютный путь/u,
      });
    }
  }

  assert.equal(await readCurrentElf(home), before);
});

test('неполная или чужая квитанция не подтверждает владение файлом', async (t) => {
  const { env } = await globalInstall(t);
  const home = env.GRIGDESK_DEEPSEEK_DATA_HOME;
  const dir = path.join(home, 'versions/v0.0.1');
  const file = path.join(dir, 'deepseek');
  const receipt = path.join(dir, 'asset.json');
  const actual = path.join(home, 'versions/v1.2.3/deepseek');

  await mkdir(dir);
  await writeFile(file, 'чужой файл');
  await writeFile(receipt, JSON.stringify({ tag: 'v0.0.1' }));
  await chmod(actual, 0o600);
  await run('dsh', ['remove', '--json'], { env });
  assert.equal(await readFile(file, 'utf8'), 'чужой файл');
  assert.equal(JSON.parse(await readFile(receipt, 'utf8')).tag, 'v0.0.1');
  await assert.rejects(lstat(actual), { code: 'ENOENT' });
});

test('поздняя ошибка удаления возвращает все версии и оставляет рабочий current', async (t) => {
  const { env, put } = await globalInstall(t);
  const home = env.GRIGDESK_DEEPSEEK_DATA_HOME;
  const current = path.join(home, 'current');

  await put('1.2.4');
  await rm(current);
  await symlink('versions/v1.2.3', current);
  const before = await run('dsh', ['status', '--json'], { env });
  const first = path.join(home, 'versions/v1.2.3/deepseek');
  const second = path.join(home, 'versions/v1.2.4/deepseek');
  const bytes = await readFile(first);

  for (const blocked of [path.dirname(second), home]) {
    await chmod(blocked, 0o500);

    try {
      await assert.rejects(run('dsh', ['remove', '--json'], { env }), {
        code: 1, stdout: '', stderr: /EACCES/u,
      });
    } finally {
      await chmod(blocked, 0o755);
    }

    assert.equal((await run('dsh', ['status', '--json'], { env })).stdout, before.stdout);
    assert.equal(await readCurrentElf(home), first);
    assert.deepEqual(await readFile(first), bytes);
    assert.deepEqual(await readFile(second), bytes);
    assert.deepEqual(JSON.parse((await run('dsh', [], { env })).stdout), ['chat']);
  }

  await run('dsh', ['remove', '--json'], { env });
  assert.equal(await readCurrentElf(home), null);
});

test('отказ чтения версий в postinstall не переключает current', async (t) => {
  const { env, put } = await globalInstall(t);
  const home = env.GRIGDESK_DEEPSEEK_DATA_HOME;
  const versions = path.join(home, 'versions');
  const before = await readCurrentElf(home);

  await chmod(versions, 0o300);

  try {
    await assert.rejects(put('1.2.4'), /EACCES/u);
    assert.equal(await readCurrentElf(home), before);
  } finally {
    await chmod(versions, 0o755);
  }
});

test('GrigDesk проверяет подготовленный ELF до включения, подмена не проходит', async (t) => {
  const { env, put, release } = await globalInstall(t);
  const home = env.GRIGDESK_DEEPSEEK_DATA_HOME;
  const before = await readCurrentElf(home);
  const stage = await mkdtemp(path.join(env.HOME, 'stage-'));
  const candidate = path.join(stage, 'deepseek');

  await put('1.2.4', { GRIGDESK_DSH_STAGE: stage });
  assert.equal(await readCurrentElf(home), before);
  const bytes = await readFile(candidate);
  const approved = createHash('sha256').update(bytes).digest('hex');
  const publish = () => run('dsh', ['install', '--json'], {
    env: { ...env, GRIGDESK_DSH_STAGE: stage, GRIGDESK_DSH_APPROVED_SHA256: approved },
  });
  const requests = release.requests.length;

  await writeFile(candidate, Buffer.alloc(bytes.length));
  await assert.rejects(publish(), { code: 1, stdout: '', stderr: /Контрольная сумма/u });
  assert.equal(await readCurrentElf(home), before);

  await writeFile(candidate, bytes);
  const result = JSON.parse((await publish()).stdout);

  assert.equal(await realpath(result.binary), path.join(home, 'versions/v1.2.4/deepseek'));
  assert.equal(release.requests.length, requests);
});

test('обновление снимает только старые ссылки на входы этого пакета', async (t) => {
  const { env, prefix, put } = await globalInstall(t);
  const local = path.join(env.HOME, '.local/bin');
  const bin = path.join(prefix, 'lib/node_modules/@grigdesk/dsh/bin');
  const other = path.join(env.HOME, 'qwen-code');

  await mkdir(local, { recursive: true });
  await symlink(path.join(bin, 'deepseek.mjs'), path.join(local, 'dsh'));
  await symlink(path.join(bin, 'deepseek.mjs'), path.join(local, 'deepseek'));
  await writeFile(path.join(local, 'glm'), 'пользовательская команда');
  await symlink(other, path.join(local, 'qwen'));
  await put('1.2.4');
  assert.deepEqual((await readdir(local)).sort(), ['glm', 'qwen']);
  assert.equal(await readlink(path.join(local, 'qwen')), other);
  assert.equal(await readFile(path.join(local, 'glm'), 'utf8'), 'пользовательская команда');
  assert.equal(await realpath(path.join(prefix, 'bin/dsh')), path.join(bin, 'dsh.mjs'));
});
