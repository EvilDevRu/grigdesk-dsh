import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getAsset, isSea } from 'node:sea';
import { promisify } from 'node:util';

import { sha256, sha256File } from './hash.ts';

const run = promisify(execFile);
let factory: string | undefined;

/**
 * Для сборки из исходников без SEA штатный PowerShell берётся из SystemRoot,
 * а отсутствие PID определяется отдельно от ошибок чтения времени запуска.
 */
function systemProcessProbe(pid: number): { command: string; args: string[] } | undefined {
  const root = process.env.SystemRoot ?? process.env.windir;

  if (!root || !path.isAbsolute(root)) {
    return undefined;
  }

  const script = `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) } `
    + 'catch [System.ArgumentException] { exit 3 } catch { exit 1 }; '
    + 'try { [Console]::WriteLine($p.StartTime.ToUniversalTime().Ticks) } catch { exit 1 }';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  return {
    command: path.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
  };
}

/** Сервер передаёт путь уже выбранной фабрики.
 * Общий код блокировок не ищет программу по PATH.
 */
export function configureWindowsProcessIdentity(file: string): void {
  if (!path.isAbsolute(file)) {
    throw new Error('windows_process_helper_invalid');
  }

  factory = file;
}

/**
 * В поставке ещё нет распакованных файлов. Для пробы берём только встроенный
 * Win32-инструмент, проверяем его до запуска и убираем свой временный каталог.
 */
async function nativeStartTime(pid: number): Promise<string> {
  const name = 'process-identity.exe';
  const bytes = Buffer.from(getAsset(name));
  const digest = getAsset(name + '.sha256', 'utf8');

  if (sha256(bytes) !== digest) {
    throw new Error('windows_process_helper_invalid');
  }

  const temporary = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(temporary, 'dsh-'));
  const file = path.join(directory, name);

  try {
    await fs.writeFile(file, bytes, { flag: 'wx' });

    if (await fs.realpath(file) !== file || await sha256File(file) !== digest) {
      throw new Error('windows_process_helper_invalid');
    }

    const { stdout } = await run(file, [String(pid)], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024,
      env: { SystemRoot: process.env.SystemRoot },
    });

    return stdout.trim();
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Метка относится к живому процессу. Пустой ответ и ошибки проверки
 * не должны разрешать снятие блокировки другого экземпляра.
 */
async function probeStartTime(pid: number): Promise<string> {
  if (isSea() && process.platform === 'win32') {
    return nativeStartTime(pid);
  }

  const probe = factory
    ? { command: factory, args: ['_windows-starttime', String(pid)] }
    : systemProcessProbe(pid);

  if (!probe) {
    return '';
  }

  const { stdout } = await run(probe.command, probe.args, {
    timeout: factory ? 5000 : 20_000,
    maxBuffer: 16_384,
    windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot },
  });
  const result = stdout.trim();

  // Фабрика возвращает FILETIME, PowerShell и встроенная утилита — UTC ticks.
  return factory && /^\d+$/u.test(result) ? String(BigInt(result) + 504911232000000000n) : result;
}

/** Различает отсутствие процесса и невозможность проверить владельца.
 * При недоступном helper блокировка сохраняет статус «неизвестно».
 */
export async function readWindowsProcessStart(pid: number): Promise<{
  starttime?: string;
  dead: boolean;
}> {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) {
    return { dead: false };
  }

  try {
    const starttime = await probeStartTime(pid);

    return /^\d+$/u.test(starttime) ? { starttime, dead: false } : { dead: false };
  } catch (error) {
    const { code, signal } = error as { code?: number | string; signal?: string };

    if (code !== 3 && process.env.GRIGDESK_DSH_LAUNCHER_TRACE === '1') {
      process.stderr.write(`Проверка владельца блокировки Windows: ${code ?? signal ?? 'нет статуса'}\n`);
    }

    return { dead: code === 3 };
  }
}
