import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { sha256File } from '../lib/node/hash.ts';

const run = promisify(execFile);
const source = fileURLToPath(new URL('../build/windows/process_identity.go', import.meta.url));

/**
 * Windows проверяет владельца lock до распаковки payload, поэтому утилита
 * лежит в отдельном ресурсе SEA. Она использует только стандартную библиотеку Go.
 */
export async function stageWindowsProcessAssets(work: string, target: string): Promise<Record<string, string>> {
  if (target !== 'win32-x64' && target !== 'win32-arm64') {
    throw new Error('Неизвестная архитектура утилиты Windows');
  }

  const name = 'process-identity.exe';
  const file = path.join(work, name);

  await run('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', file, source], {
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOOS: 'windows',
      GOARCH: target === 'win32-x64' ? 'amd64' : 'arm64',
      GOWORK: 'off',
    },
  });
  await writeFile(file + '.sha256', await sha256File(file), { flag: 'wx' });

  return {
    [name]: name,
    [name + '.sha256']: name + '.sha256',
  };
}
