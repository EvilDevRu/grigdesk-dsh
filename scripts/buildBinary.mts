import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { build } from 'esbuild';

import { decodeDeepSeekRuntimeInfo } from '../lib/chat/deepSeekBinary.ts';
import {
  componentNodeRuntimeManifest, readTargetNodeRuntime, seaHostTarget, SEA_FUSE,
} from '../lib/node/nodeRuntime.ts';
import { stageDarwinProcessAssets } from '../lib/node/processIdentity.ts';
import { downloadFile, injectSea } from '../lib/node/seaBuild.ts';
import { executableName } from '../lib/runtime/executable.ts';

import { stageWindowsProcessAssets } from './windowsProcessAsset.mts';
import { prepareBinaryPayload } from './buildPayload.mts';
import { executeBinaryBuild, parseBuildArgs, type BinaryBuildOptions } from './buildSteps.mts';

const run = promisify(execFile);
const packageDir = fileURLToPath(new URL('..', import.meta.url));

/**
 * Все три entry собираются внутри work, готовый ELF не импортирует исходники или npm deps.
 * CJS-launcher не использует snapshot, worker bootstrap и verifier исполняются обычным Node.
 */
export async function bundleBinaryEntries(work: string): Promise<void> {
  for (const [entry, output, format] of [
    ['src/launcher/main.ts', 'bundle.cjs', 'cjs'],
    ['src/launcher/workerBootstrap.ts', 'worker-bootstrap.mjs', 'esm'],
    ['src/runtime/verifyWorker.ts', 'worker-verify.mjs', 'esm'],
  ] as const) {
    const result = await build({
      absWorkingDir: packageDir,
      entryPoints: [entry],
      outfile: path.join(work, output),
      bundle: true,
      platform: 'node',
      target: 'node24',
      format,
      logLevel: 'silent',
    });

    if (result.warnings.length > 0) {
      throw new Error(result.warnings.map((warning) => warning.text).join('\n'));
    }
  }
}

/**
 * Реальные run/postject/download принадлежат builder, тестовый execute API внедряет их отдельно.
 * Публикация разрешена лишь после metadata и полного --verify собственным обычным Node.
 */
/**
 * Пробы ELF идут без PATH и ключей; единственное исключение — диагностический флаг
 * трассировки самого launcher, чтобы журнал сборки показал причину отказа worker.
 */
function smokeEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: '',
    ...process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
    ...(process.env.GRIGDESK_DSH_LAUNCHER_TRACE ? { GRIGDESK_DSH_LAUNCHER_TRACE: '1' } : {}),
  };
}

export async function buildDeepSeekBinary(options: BinaryBuildOptions) {
  const target = seaHostTarget();
  const manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  const runtime = await readTargetNodeRuntime(componentNodeRuntimeManifest(packageDir, target), target);

  return executeBinaryBuild(options, {
    platform: process.platform,
    arch: process.arch,
    runtime,
    defaultBinaryVersion: manifest.version,
    download: downloadFile,
    run: (command, args, input) => run(command, args, { ...input, maxBuffer: 4 * 1024 * 1024 }),
    bundle: bundleBinaryEntries,
    prepare: (work, buildOptions) => prepareBinaryPayload(work, buildOptions, target),
    postject: async (work) => {
      const root = path.join(packageDir, 'node_modules/postject');
      const postject = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      const cli = path.join(root, typeof postject.bin === 'string' ? postject.bin : postject.bin.postject);

      await injectSea({
        target,
        work,
        node: process.execPath,
        postject: cli,
        executable: executableName('deepseek'),
        fuse: SEA_FUSE,
        run: (file, args, options) => run(file, args, { ...options, maxBuffer: 4 * 1024 * 1024 }),
      });
    },
    assets: target.startsWith('win32-') ? (work) => stageWindowsProcessAssets(work, target)
      : target === 'darwin-arm64' ? (work) => stageDarwinProcessAssets(work) : undefined,
    smoke: async (binary, expected, work) => {
      const result = await run(binary, ['--runtime-info', '--json'], { env: smokeEnvironment(), timeout: 30000 });
      const info = decodeDeepSeekRuntimeInfo(JSON.parse(result.stdout));

      if (info.packageId !== expected.packageId || info.platform !== process.platform
        || info.arch !== process.arch || result.stderr !== '') {
        throw new Error('Metadata smoke DeepSeek не подтвердил candidate');
      }

      const verifyArgs = ['--cache-dir', path.join(work, 'smoke-cache'), '--verify', '--json'];
      const verified = await run(binary, verifyArgs, {
        env: smokeEnvironment(),
        timeout: 120000,
        maxBuffer: 65536,
      });
      const proof = JSON.parse(verified.stdout);

      if (proof.packageId !== expected.packageId || proof.verified !== true || proof.glmPlugin !== true
        || verified.stderr !== '') {
        throw new Error('Полный smoke DeepSeek не подтвердил candidate');
      }
    },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseBuildArgs(process.argv.slice(2), process.cwd(), packageDir);

  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    process.exitCode = 2;
  } else {
    await buildDeepSeekBinary(parsed).then((info) => {
      process.stdout.write(`${JSON.stringify(info)}\n`);
    }, (error: unknown) => {
      const failure = error as Error & { stderr?: string; stdout?: string };

    process.stderr.write(`Сборка DeepSeek не удалась: ${failure.message}\n`);

    // stderr ELF в smoke — диагностический JSON самого launcher, без ключей пользователя.
    if (failure.stderr) {
      process.stderr.write(`launcher stderr:\n${failure.stderr}\n`);
    }
      process.exitCode = 1;
    });
  }
}
