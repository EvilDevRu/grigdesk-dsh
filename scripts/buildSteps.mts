import { chmod, copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { assertUntracked, ensureNodeArchive, publishFile, readNodeRuntime, seaHostTarget }
  from '../lib/node/nodeRuntime.ts';
import { withWorkDirectory } from '../lib/node/files.ts';
import { sha256File } from '../lib/node/hash.ts';
import { nodeArchive, nodeExtractArgs, nodeTarExecutable, seaConfig } from '../lib/node/seaBuild.ts';
import { executableName } from '../lib/runtime/executable.ts';
import { createDeepSeekMetadata, manifestBytes } from '../src/runtime/metadata.ts';
import type { DeepSeekManifest } from '../src/runtime/metadata.ts';
import type { DeepSeekRuntimeInfo } from '../lib/chat/deepSeekBinary.ts';
import type { NodeRuntime } from '../lib/node/nodeRuntime.ts';

export interface BinaryBuildOptions {
  outDir: string;
  nodeCacheDir: string;
  binaryVersion: string | null;
  payload: string | null;
  vendorDir?: string;
}

export interface BinaryBuildSteps {
  platform: string;
  arch: string;
  runtime: NodeRuntime;
  defaultBinaryVersion: string;
  download(url: string, file: string): Promise<void>;
  run(command: string, args: string[], options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  }): Promise<{ stdout: string; stderr: string }>;
  bundle(work: string): Promise<void>;
  prepare(work: string, options: BinaryBuildOptions): Promise<DeepSeekManifest>;
  postject(work: string): Promise<void>;
  smoke(binary: string, manifest: DeepSeekRuntimeInfo, work: string): Promise<void>;
  /** Дополнительные SEA-ресурсы цели (нативные инструменты), уже размещённые в work. */
  assets?(work: string): Promise<Record<string, string>>;
}

/**
 * Build-флаги проверяются до загрузок; node-cache-dir разрешается от cwd сборщика.
 * Launcher cache-dir является другим контрактом и здесь не принимается.
 */
export function parseBuildArgs(
  args: readonly string[],
  cwd: string,
  packageDir: string,
): BinaryBuildOptions | { error: string } {
  const result: BinaryBuildOptions = {
    outDir: path.resolve(packageDir, '../bin'),
    nodeCacheDir: path.join(packageDir, '.cache'),
    binaryVersion: null,
    payload: null,
  };
  const flags = new Map<string, keyof BinaryBuildOptions>([
    ['--out-dir', 'outDir'],
    ['--node-cache-dir', 'nodeCacheDir'],
    ['--binary-version', 'binaryVersion'],
    ['--payload', 'payload'],
    ['--vendor-dir', 'vendorDir'],
  ]);
  const seen = new Set<string>();

  for (let index = 0; index < args.length; index += 2) {
    const key = flags.get(args[index] ?? '');
    const value = args[index + 1];

    if (!key || seen.has(key) || !value || value.startsWith('--') || value.includes('\0')) {
      return { error: 'Ожидаются --out-dir, --node-cache-dir, --binary-version или --payload со значением' };
    }

    seen.add(key);
    result[key] = key === 'binaryVersion' ? value : path.resolve(cwd, value);
  }

  if (result.vendorDir && result.payload) {
    return { error: '--vendor-dir несовместим с --payload: candidate должен быть собран заново' };
  }

  return result;
}

/**
 * Шаги сборки внедряются отдельно, чтобы отказ каждого проверялся без настоящего postject.
 * Старый output остаётся целым до успешного smoke нового native executable.
 */
export async function executeBinaryBuild(
  options: BinaryBuildOptions,
  steps: BinaryBuildSteps,
): Promise<DeepSeekRuntimeInfo> {
  const host = seaHostTarget(steps.platform, steps.arch);
  const runtime = readNodeRuntime(steps.runtime, 'build/node-runtime.json');
  const executable = executableName('deepseek', steps.platform);
  const target = path.join(options.outDir, executable);

  if (runtime.platform !== host) {
    throw new Error('Архив worker Node другой платформы');
  }

  await assertUntracked(target);

  const archive = await ensureNodeArchive(runtime, options.nodeCacheDir, {
    download: steps.download,
    attempts: 1,
  });
  const node = nodeArchive(runtime);

  return withWorkDirectory(options.nodeCacheDir, async (work) => {
    await steps.run(nodeTarExecutable(steps.platform), nodeExtractArgs(runtime, archive, true), { cwd: work });

    if ((await readFile(path.join(work, 'LICENSE'))).length === 0) {
      throw new Error('Отсутствует лицензия worker Node');
    }

    await steps.bundle(work);

    const prepared = await steps.prepare(work, options);

    if (prepared.platform !== steps.platform || prepared.arch !== steps.arch) {
      throw new Error('Платформа готового worker отличается от нативной цели');
    }

    const manifest = createDeepSeekMetadata({
      ...prepared,
      binaryVersion: options.binaryVersion ?? steps.defaultBinaryVersion,
      launcher: await sha256File(path.join(work, 'bundle.cjs')),
    });

    await writeFile(path.join(work, 'manifest.json'), manifestBytes(manifest));
    await writeFile(path.join(work, 'package-id'), manifest.packageId);
    // Нативные инструменты Windows и macOS входят в SEA отдельными ресурсами: launcher читает
    // время старта процесса до распаковки payload, поэтому helper не может лежать только внутри него.
    const nativeAssets = steps.assets ? await steps.assets(work) : {};

    await writeFile(path.join(work, 'sea-config.json'), JSON.stringify(seaConfig({
      'manifest.json': 'manifest.json',
      'package-id': 'package-id',
      'payload.zip': 'payload.zip',
      ...nativeAssets,
    })));
    const worker = path.join(work, node.executable);
    const candidate = path.join(work, executable);

    await steps.run(worker, ['--experimental-sea-config', 'sea-config.json'], {
      cwd: work,
      env: {},
    });
    await copyFile(worker, candidate);
    await steps.postject(work);
    await chmod(candidate, 0o755);
    await steps.smoke(candidate, manifest, work);
    await publishFile(candidate, target);

    return manifest;
  });
}
