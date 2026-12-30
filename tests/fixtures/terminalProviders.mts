/**
 * Запускается в отдельном закреплённом Node со свежим HOME. Экран настоящий,
 * заменены только ввод и вывод терминала и HTTP-сервисы моделей на loopback.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { readSelection } from '../../src/launcher/chatModels.ts';
import { parseChatOptions } from '../../src/launcher/chatProfile.ts';
import { runTerminalChat } from '../../src/launcher/terminalChat.ts';
import { clean } from '../../src/launcher/tui/text.ts';

const requests: { model: string; history: string; effort?: string; authorized: boolean }[] = [];
const service = createServer(async (req, res) => {
  if (req.url === '/qwen/models' && req.method === 'GET') {
    res.end(JSON.stringify({ data: [{ id: 'qwen3-coder' }, { id: 'qwen-plus' }] }));
    return;
  }
  if (req.method !== 'POST' || !['/glm/chat/completions', '/qwen/chat/completions'].includes(req.url!)) {
    res.writeHead(404).end();
    return;
  }

  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }
  const { model, messages, reasoning_effort: effort } = JSON.parse(body);
  const key = req.url!.startsWith('/glm/') ? 'local-glm' : 'local-qwen';

  requests.push({
    model, effort, history: JSON.stringify(messages),
    authorized: req.headers.authorization === 'Bearer ' + key,
  });
  const reply = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
    id: 'answer-' + requests.length, model, created: 1, object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finish }],
  }) + '\n\n';

  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(reply({ role: 'assistant' }, null));
  if (requests.length === 1) {
    // pi-ai собирает обе реплики в один текст. Терминал восстанавливает
    // границу по исходным фрагментам, не меняя следующий запрос к модели.
    res.write(reply({ content: 'Начало ответа.' }, null));
    res.write(reply({ reasoning_content: 'Скрытый блок\n' }, null));
    res.write(reply({ reasoning_content: 'вторая строка' }, null));
  }
  res.write(reply({ content: 'Тестовый ответ ' + requests.length }, null));
  res.end(reply({}, 'stop') + 'data: [DONE]\n\n');
});

const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin });
const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 112, rows: 26 });
let output = '';

stdout.on('data', (chunk) => {
  output += chunk.toString('utf8');
});
Object.defineProperty(process, 'stdin', { value: stdin });
Object.defineProperty(process, 'stdout', { value: stdout });

/**
 * Текст ответа приходит до конца хода. Следующую команду вводим только
 * после отметки «Готово» за соответствующим ответом, когда ввод уже доступен.
 */
async function step(line: string, marker: string): Promise<void> {
  if (line) {
    output = '';
    stdin.write(line + '\r');
  }
  const deadline = performance.now() + 15000;
  const prompt = line && !line.startsWith('/');
  const ready = () => {
    const text = clean(output);
    const index = text.indexOf(marker);

    return index >= 0 && (!prompt || text.includes('Готово ·', index + marker.length));
  };
  while (!ready() && performance.now() < deadline) {
    await delay(15);
  }

  assert.ok(ready(), marker + '\n' + clean(output).slice(-1800));
  assert.doesNotMatch(clean(output), /local-glm|local-qwen/u);
}

/**
 * Конфигурация должна влиять на следующий запрос даже при непустой истории.
 * Проверяем и разделение чатов, и отказ подключения без ключа DeepSeek.
 */
async function exercise(): Promise<void> {
  const launcher = [join(process.argv[2]!, 'entry.mjs')];
  const options = parseChatOptions(['-p', 'glm', '--mode', 'read-only', '--no-update-check']);
  const chat = runTerminalChat(options, launcher);

  try {
    await step('', 'Спроси что угодно');
    await step('/status', 'GLM (Z.ai) · glm-4.7 · high');
    await step('первый-запрос-glm', 'Тестовый ответ 1');
    assert.match(clean(output), /Начало ответа\..*Размышление +▸ 2 строки.*Тестовый ответ 1/su);
    assert.doesNotMatch(clean(output), /Скрытый блок|Начало ответа\.Тестовый ответ/u);
    await step('/provider deepseek', 'Текущая сессия сохранена');
    await step('/model glm-5.3', 'Модель · glm-5.3');
    await step('/effort low', 'Уровень рассуждения · low');
    await step('продолжить-glm', 'Тестовый ответ 2');
    await step('/executor qwen', 'Исполнитель · Qwen');
    await step('начало-qwen', 'Тестовый ответ 3');
    await step('/model qwen-plus', 'Модель · qwen-plus');
    await step('продолжить-qwen', 'Тестовый ответ 4');
    await step('/provider glm', 'Исполнитель · GLM');
    await step('/status', 'GLM (Z.ai) · glm-5.3 · low');
    await step('новый-чат-glm', 'Тестовый ответ 5');
    assert.deepEqual(requests.map((call) => call.model), [
      'glm-4.7', 'glm-5.3', 'qwen3-coder', 'qwen-plus', 'glm-5.3',
    ]);
    assert.ok(requests.every(({ authorized }) => authorized));
    assert.equal(requests[1]!.effort, 'low');
    assert.match(requests[1]!.history, /первый-запрос-glm/u);
    assert.doesNotMatch(requests[1]!.history, /Размышление/u);
    assert.doesNotMatch(requests[2]!.history, /первый-запрос-glm/u);
    assert.match(requests[3]!.history, /начало-qwen/u);
    assert.doesNotMatch(requests[4]!.history, /первый-запрос-glm|начало-qwen/u);
    assert.deepEqual(await readSelection('glm'), { model: 'glm-5.3', effort: 'low' });
    assert.equal((await readSelection('qwen')).model, 'qwen-plus');
    stdin.write('/exit\r');
    assert.equal(await chat, 0);
  } finally {
    stdin.write('\x03\x03');
    await chat;
  }
}

service.listen(0, '127.0.0.1');
await once(service, 'listening');
try {
  const address = service.address();

  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  process.env = {
    PATH: process.env.PATH, HOME: process.cwd(), TMPDIR: process.cwd(),
    GRIGDESK_DEEPSEEK_HOME: join(process.cwd(), 'providers'),
    ZAI_API_KEY: 'local-glm', GRIGDESK_DSH_GLM_LOOPBACK_URL: base + '/glm',
    QWEN_API_KEY: 'local-qwen', QWEN_BASE_URL: base + '/qwen',
  };
  await exercise();
} finally {
  service.close();
}
