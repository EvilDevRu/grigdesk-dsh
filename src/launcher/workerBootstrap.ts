import { pathToFileURL } from 'node:url';

const entry = process.argv[2]!;
let stopping = false;

process.argv = [process.argv[0]!, ...process.argv.slice(2)];

/**
 * Disconnect наблюдается до импорта Harness и запуска его управляемых команд.
 * При смерти launcher worker получает штатный SIGTERM даже во время загрузки.
 */
function requestStop(): void {
  if (stopping) {
    return;
  }

  stopping = true;

  if (process.platform === 'win32') {
    // kill на Windows принудительно завершает процесс, минуя dispose.
    // Доставляем событие в уже установленный обработчик host без второго сигнала.
    if (!process.emit('SIGTERM', 'SIGTERM')) {
      process.exit(0);
    }

    return;
  }

  process.kill(process.pid, 'SIGTERM');
}

process.once('disconnect', requestStop);

if (!process.connected) {
  process.exit(0);
}

const index = process.argv.indexOf('--profile');
const profile = index >= 0 ? process.argv[index + 1] : undefined;
const webPipe = profile === 'web' && process.platform === 'win32'
  && process.env.GRIGDESK_DSH_STOP_ON_EOF === '1';

delete process.env.GRIGDESK_DSH_STOP_ON_EOF;

if (profile === 'acp' || webPipe) {
  process.stdin.once('end', requestStop);
}

if (webPipe) {
  // У web нет читателя ACP. Отдельная труба служит только для завершения
  // принадлежащего серверу процесса и не затрагивает терминальный запуск.
  process.stdin.resume();
}

await import(pathToFileURL(entry).href);
process.channel?.unref();
