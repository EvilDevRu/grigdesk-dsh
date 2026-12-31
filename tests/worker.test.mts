import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { transform } from 'esbuild';

import { runLauncherWorker } from '../src/launcher/worker.ts';

/**
 * Подменяем bootstrap локальной программой. Аргументы Node, forwarding, IPC и итог
 * остаются за launcher, поэтому тест видит параметры и сигналы настоящего процесса.
 */
async function workerCase(t: test.TestContext, body: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'launcher-disposal-'));

  t.after(() => rm(directory, { recursive: true, force: true }));
  await symlink(process.execPath, path.join(directory, 'node'));
  await writeFile(path.join(directory, 'worker-bootstrap.mjs'), body);

  return runLauncherWorker({
    directory,
    entry: 'fixture',
    args: [],
    capture: true,
  });
}

test('launcher даёт worker 2 секунды на выбор семейства сети', async (t) => {
  const result = await workerCase(t, `
import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
process.stdout.write(String(getDefaultAutoSelectFamilyAttemptTimeout()));
`);

  assert.equal(result.code, 0);
  assert.equal(result.stdout, '2000');
});

for (const code of [0, 130]) {
  test(`launcher сохраняет подтверждённый ${code} после добивания worker`, async (t) => {
    const result = await workerCase(t, `
setInterval(() => {}, 1000);
process.send({ type: 'worker-disposed', code: ${code} });
`);

    assert.equal(result.code, code);
  });
}

test('launcher не принимает повреждённое подтверждение и выход без кода', async (t) => {
  const result = await workerCase(t, `
process.send({ type: 'worker-disposed', code: 1 });
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 30);
`);

  assert.equal(result.code, 75);
});

test('внешний SIGKILL после подтверждения не становится добиванием launcher', async (t) => {
  const result = await workerCase(t, `
process.send({ type: 'worker-disposed', code: 0 }, () => process.kill(process.pid, 'SIGKILL'));
`);

  assert.equal(result.code, 75);
});

test('переполнение capture остаётся отказом даже после подтверждения', async (t) => {
  const result = await workerCase(t, `
setInterval(() => {}, 1000);
process.on('SIGTERM', () => {});
process.stdout.write('x'.repeat(70000), () => process.send({ type: 'worker-disposed', code: 0 }));
`);

  assert.equal(result.code, 75);
});

test('реальный код отказа worker не заменяется подтверждённым кодом', async (t) => {
  const result = await workerCase(t, `
process.send({ type: 'worker-disposed', code: 0 }, () => process.exit(75));
`);

  assert.equal(result.code, 75);
});

/**
 * Изолируем саму production stop-функцию без загрузки всего host и внешних сервисов.
 * Управляемые dispose, IPC и таймер проверяют порядок эффектов; весь host покрывает ELF-тест.
 */
async function hostStop(dispose: () => Promise<void>, connected = true) {
  const source = await readFile(new URL('../src/host/entry.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function stop(code)');
  const end = source.indexOf("process.once('SIGTERM'", start);
  const messages: unknown[] = [];
  const exits: number[] = [];
  const timers: { callback: () => void; milliseconds: number }[] = [];
  const stop = runInNewContext(`let stopping = false;\n${source.slice(start, end)}\nstop`, {
    context: { fiber: { dispose } },
    process: {
      connected,
      send(message: unknown, callback: () => void) {
        messages.push(JSON.parse(JSON.stringify(message)));
        callback();
      },
      exit: (code: number) => exits.push(code),
    },
    setTimeout(callback: () => void, milliseconds: number) {
      timers.push({ callback, milliseconds });
    },
  }) as (code: number) => Promise<void>;

  return {
    stop,
    messages,
    exits,
    timers,
  };
}

test('host подтверждает уборку строго после разрешения dispose', async () => {
  let finish!: () => void;
  const fixture = await hostStop(() => new Promise<void>((resolve) => {
    finish = resolve;
  }));
  const stopped = fixture.stop(130);

  assert.deepEqual(fixture.messages, []);
  assert.deepEqual(fixture.exits, []);
  finish();
  await stopped;
  assert.deepEqual(fixture.messages, [{ type: 'worker-disposed', code: 130 }]);
  assert.deepEqual(fixture.exits, [130]);
});

test('ошибка dispose не даёт подтверждения', async () => {
  const fixture = await hostStop(async () => {
    throw new Error('disposer failed');
  });

  await assert.rejects(fixture.stop(0), /disposer failed/u);
  assert.deepEqual(fixture.messages, []);
});

test('зависший dispose сохраняет deadline 3 с и код 75 без IPC', async () => {
  const fixture = await hostStop(() => new Promise(() => {}));

  void fixture.stop(0);
  assert.equal(fixture.timers[0]!.milliseconds, 3000);
  fixture.timers[0]!.callback();
  assert.deepEqual(fixture.messages, []);
  assert.deepEqual(fixture.exits, [75]);
});

test('без IPC и при нештатном коде host не подтверждает уборку', async () => {
  for (const [connected, code] of [[false, 0], [true, 1]] as const) {
    const fixture = await hostStop(async () => {}, connected);

    await fixture.stop(code);
    assert.deepEqual(fixture.messages, []);
    assert.deepEqual(fixture.exits, [code]);
  }
});

for (const profile of ['acp', 'web']) {
  test(`Windows завершает ${profile} по EOF через обработчик host`, { timeout: 10000 }, async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'worker-eof-'));
    const bootstrap = path.join(directory, 'worker-bootstrap.mjs');
    const entry = path.join(directory, 'fixture.mjs');
    const source = await readFile(new URL('../src/launcher/workerBootstrap.ts', import.meta.url), 'utf8');
    const { code } = await transform(source, {
      format: 'esm',
      loader: 'ts',
      define: { 'process.platform': '"win32"' },
    });

    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(bootstrap, code);
    // В отличие от Linux, Windows убивает процесс даже при kill('SIGTERM').
    // Код 130 возможен только через обработчик и подтверждение после dispose.
    await writeFile(entry, `
process.kill = () => process.exit(75);
process.once('SIGTERM', () => {
  setImmediate(() => process.send('disposed', () => process.exit(130)));
});
if (process.argv.includes('acp')) {
  process.stdin.resume();
}
process.send(process.env.GRIGDESK_DSH_STOP_ON_EOF || 'ready');
`);

    const child = fork(bootstrap, [entry, '--profile', profile], {
      env: { ...process.env, GRIGDESK_DSH_STOP_ON_EOF: '1' },
      silent: true,
      execArgv: [],
    });

    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });

    const exit = once(child, 'close');

    assert.equal((await once(child, 'message'))[0], 'ready');

    const disposed = once(child, 'message');

    child.stdin!.end();
    assert.equal((await disposed)[0], 'disposed');
    assert.deepEqual(await exit, [130, null]);
  });
}
