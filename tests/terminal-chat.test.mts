import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { GLM_ROUTE_KEY_ENV } from '../lib/glm/contract.ts';
import { openChatAcp } from '../src/launcher/chatAcp.ts';
import { chatHelp, createChatProfile, parseChatOptions } from '../src/launcher/chatProfile.ts';
import { resolveChatOption, toolPhase } from '../src/launcher/terminalChat.ts';
import type { ToolBlock } from '../src/launcher/tui/screen.ts';

test('справка и ошибка аргументов указывают на команду из npm', () => {
  assert.match(chatHelp, /  dsh chat \[/u);
  assert.match(chatHelp, /\/model .*\/effort .*\/mode /u);
  assert.match(chatHelp, /\/skills или \$ .*\/update/u);
  assert.throws(() => parseChatOptions(['--unknown']), /dsh chat --help/u);
});

test('старые имена Flash выбирают только доступную модель официального API', () => {
  const flash = { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' };
  const pro = { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' };
  const other = { value: '["qwen","deepseek-flash"]', name: 'Flash' };
  const choices = [other, flash, pro];

  for (const id of ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
    const old = { value: JSON.stringify(['deepseek-official', id]), name: id };

    assert.equal(resolveChatOption('model', choices, id), flash.value);
    assert.equal(resolveChatOption('model', choices, old.value), flash.value);
    assert.equal(resolveChatOption('model', [...choices, old], id), flash.value);
    assert.equal(resolveChatOption('model', [old, pro], id), old.value);
    const custom = { value: JSON.stringify(['qwen', id]), name: id };

    assert.equal(resolveChatOption('model', [...choices, custom], id), custom.value);
    assert.equal(resolveChatOption('model', [other, pro], id), undefined);
    assert.equal(resolveChatOption('model', choices, JSON.stringify(['qwen', id])), undefined);
    assert.equal(resolveChatOption('reasoning_effort', choices, id), undefined);
  }

  assert.equal(resolveChatOption('model', choices, 'deepseek-v4-pro'), pro.value);
  assert.equal(resolveChatOption('model', choices, 'deepseek-flash-1214'), undefined);
});

test('фаза строки активности называет последний незавершённый инструмент сессии', () => {
  const block: ToolBlock = { expanded: false, tool: { name: '', command: '', status: '', output: '' } };
  const call = (title: string, status: string) => ({ block, event: { title, status } });
  const tracked = new Map([['a', call('bash', 'in_progress')], ['b', call('read', 'pending')]]);

  assert.equal(toolPhase(tracked), 'Выполняет read…');
  tracked.set('b', call('read', 'completed'));
  assert.equal(toolPhase(tracked), 'Выполняет bash…', 'параллельный инструмент ещё работает');
  tracked.set('a', call('bash', 'failed'));
  assert.equal(toolPhase(tracked), 'Ответ модели…');
  assert.equal(toolPhase(new Map([['c', call('', 'in_progress')]])), 'Выполняет инструмент…',
    'имя без заголовка не оставляет пустую фазу');
});

test('параметры терминального чата выбирают одно подключение, разрешения и рабочую папку', () => {
  const args = ['--glm-mode', 'coding-plan', '-C', 'папка проекта', '--mode', 'read-only'];
  const options = parseChatOptions(args, '/tmp');

  assert.equal(options.provider, 'glm');
  assert.equal(options.glmMode, 'coding-plan');
  assert.equal(options.cwd, '/tmp/папка проекта');
  assert.equal(options.mode, 'read-only');
  assert.equal(parseChatOptions(['--no-update-check']).noUpdateCheck, true);
  assert.equal(parseChatOptions(['--mode=ask']).provider, 'glm');
  assert.throws(() => parseChatOptions(['-p', 'qwen', '--mode', 'ask']), /только для GLM/u);
  assert.throws(() => parseChatOptions(['--mode', 'ask', '--qwen-service', 'token-plan']), /GLM/u);
  assert.throws(() => parseChatOptions(['-p', 'deepseek', '--glm-mode', 'api']), /применяется к GLM/u);
  assert.throws(() => parseChatOptions(['--last', '--resume', 'session']), /один способ продолжения/u);
  assert.throws(() => parseChatOptions(['--mode', 'danger-full-access']), /режим доступа/u);
});

test('терминальный профиль разделяет ключи и память GLM, Qwen и режимов доступа', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-terminal-profile-'));
  const values = {
    GRIGDESK_DEEPSEEK_HOME: root,
    DEEPSEEK_API_KEY: 'hidden-deepseek-key',
    ZAI_API_KEY: 'скрытый-ключ-обычного-api',
    ZAI_CODING_API_KEY: 'скрытый-ключ-подписки',
    QWEN_API_KEY: 'hidden-qwen-key',
    QWEN_BASE_URL: 'http://127.0.0.1:1/v1',
    QWEN_MODELS: 'qwen-plus,qwen-coder,qwen-plus',
  };
  const saved = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);

  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    await rm(root, { recursive: true, force: true });
  });

  const signal = new AbortController().signal;
  const api = await createChatProfile(parseChatOptions(['--glm-mode', 'api']), 'glm', 'read-only', signal);
  const planArgs = parseChatOptions(['--glm-mode', 'coding-plan']);
  const plan = await createChatProfile(planArgs, 'glm', 'read-only', signal);
  const qwen = await createChatProfile(parseChatOptions(['-p', 'qwen']), 'qwen', 'workspace-write', signal);
  const askOptions = parseChatOptions(['--mode', 'ask', '--add-dir', root]);
  const ask = await createChatProfile(askOptions, 'glm', 'ask', signal);
  const auto = await createChatProfile(askOptions, 'glm', 'workspace-write', signal);

  assert.notEqual(ask.env.DSH_HOME, auto.env.DSH_HOME);
  assert.equal(ask.env.GRIGDESK_DSH_TERMINAL_ASK, '1');
  assert.equal(auto.env.GRIGDESK_DSH_TERMINAL_ASK, undefined);
  assert.equal(api.env.GRIGDESK_DSH_TERMINAL_ASK, undefined);
  assert.equal(qwen.env.GRIGDESK_DSH_TERMINAL_ASK, undefined);
  await assert.rejects(createChatProfile(askOptions, 'qwen', 'ask', signal), /только для GLM/u);
  await assert.rejects(createChatProfile({ ...askOptions, schedule: true }, 'glm', 'ask', signal),
    /--schedule/u);

  assert.equal(api.env[GLM_ROUTE_KEY_ENV], values.ZAI_API_KEY);
  assert.equal(plan.env[GLM_ROUTE_KEY_ENV], values.ZAI_CODING_API_KEY);
  assert.equal(api.env.QWEN_API_KEY, undefined);
  assert.equal(qwen.env[GLM_ROUTE_KEY_ENV], undefined);
  assert.notEqual(api.env.DSH_HOME, plan.env.DSH_HOME);
  assert.match(qwen.env.DSH_HOME!, /qwen-.+\/workspace-write$/u);
  const patch = await readFile(qwen.args[3]!, 'utf8');
  assert.doesNotMatch(patch, /скрытый-ключ|hidden-qwen-key/u);
  assert.match(patch, /"baseURL":"http:\/\/127\.0\.0\.1:1\/v1"/u);
  assert.equal(patch.match(/qwen-plus/gu)?.length, 2);

  // Loader заменяет config строки целиком: штатная таблица presets обязана ехать вместе с defaultPreset.
  const patches = (value: string) => JSON.parse(value) as Array<Record<string, any>>;
  const byId = (value: string, id: string) => patches(value).find((entry) => entry.id === id);
  const qwenPatches = patches(patch);
  const permission = byId(patch, 'permission');
  const askPatch = await readFile(ask.args[3]!, 'utf8');

  assert.equal(byId(askPatch, 'permission')?.config.defaultPreset, 'workspace-write');
  assert.equal(byId(askPatch, 'sandbox-policy')?.config.mode, 'workspace-write');
  assert.deepEqual(byId(askPatch, 'sandbox-policy')?.config.additionalWritableRoots, [root]);
  assert.match(askPatch, /dsh-tool-ask-user/u);
  assert.match(patch, /dsh-tool-ask-user/u);
  await ask.cleanup();
  await auto.cleanup();

  assert.equal(permission?.config.defaultPreset, 'workspace-write');
  assert.deepEqual(Object.keys(permission?.config.presets).sort(),
    ['danger-full-access', 'read-only', 'workspace-write']);
  assert.equal(byId(patch, 'sandbox-policy')?.config.mode, 'workspace-write');
  assert.equal(byId(patch, 'sandbox-policy')?.config.workspaceRoot, process.cwd());
  assert.equal(byId(patch, 'acp')?.config.provider, 'qwen');
  const reserve = byId(patch, 'compaction-basic')?.config.headroomTokens;
  assert.ok(reserve > 0 && 32768 - 8192 - reserve > 0, 'после смены модели Qwen нужен бюджет истории');
  assert.equal(byId(askPatch, 'compaction-basic'), undefined);
  assert.ok(qwenPatches.some((entry) => entry.insert?.[0]?.id === 'llm-pi-ai'
    && entry.insert[0].config?.providers?.qwen));
  for (const id of ['llm-deepseek', 'llm-deepseek-account', 'web-search-deepseek', 'session-title-llm',
    'schedule', 'goal-round-driver', 'tool-jobs', 'tool-workflow', 'workflow-worker-thread']) {
    assert.equal(byId(patch, id)?.disabled, true, `${id} остался включён без аккаунта DeepSeek`);
  }

  // Посторонние модельные ключи не доходят до чужого провайдера.
  assert.equal(qwen.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(api.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(api.env.QWEN_API_KEY, undefined);

  const readOnly = await createChatProfile(parseChatOptions(['-p', 'deepseek', '--mode', 'read-only']),
    'deepseek', 'read-only', signal);
  const readOnlyPatch = await readFile(readOnly.args[3]!, 'utf8');

  assert.equal(byId(readOnlyPatch, 'permission')?.config.defaultPreset, 'read-only');
  assert.equal(byId(readOnlyPatch, 'sandbox-policy')?.config.mode, 'read-only');
  assert.equal(byId(readOnlyPatch, 'acp'), undefined);
  assert.equal(byId(readOnlyPatch, 'llm-deepseek'), undefined);
  assert.doesNotMatch(readOnlyPatch, /llm-pi-ai|hidden-deepseek-key/u);
  assert.equal(readOnly.env.DEEPSEEK_API_KEY, values.DEEPSEEK_API_KEY);
  assert.equal(readOnly.env[GLM_ROUTE_KEY_ENV], undefined);
  await readOnly.cleanup();
  await qwen.cleanup();
  await assert.rejects(readFile(qwen.args[3]!, 'utf8'), { code: 'ENOENT' });

  let status = 200;
  const server = createServer((request, response) => {
    assert.equal(request.url, '/v1/models');
    assert.equal(request.headers.authorization, `Bearer ${values.QWEN_API_KEY}`);
    const data = [
      { id: 'qwen3.8-plus' }, { id: 'qwen3-tts-flash' }, { id: 'qwen3-embedding' }, { id: 'qwen-plus' },
    ];
    response.statusCode = status;
    response.end(JSON.stringify({ data }));
  });
  t.after(() => {
    server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  process.env.QWEN_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  delete process.env.QWEN_MODELS;
  const discovered = await createChatProfile(parseChatOptions(['-p', 'qwen']), 'qwen', 'read-only', signal);
  const listingPatch = await readFile(discovered.args[3]!, 'utf8');
  assert.match(listingPatch, /qwen3\.8-plus/u);
  assert.doesNotMatch(listingPatch, /qwen3-(?:tts|embedding)/u);
  await discovered.cleanup();

  const withModel = parseChatOptions(['-p', 'qwen', '-m', 'qwen-plus']);
  const full = await createChatProfile(withModel, 'qwen', 'read-only', signal);
  const allModels = await readFile(full.args[3]!, 'utf8');

  assert.match(allModels, /qwen3\.8-plus.*qwen-plus/u, '-m сохраняет порядок и все модели из /models');
  assert.doesNotMatch(allModels, /qwen3-(?:tts|embedding)/u);
  await full.cleanup();

  status = 404;
  const manual = await createChatProfile(withModel, 'qwen', 'read-only', signal);
  assert.match(await readFile(manual.args[3]!, 'utf8'), /qwen-plus/u);
  await manual.cleanup();
  const defaults = parseChatOptions(['-p', 'qwen']);
  const savedModel = await createChatProfile(defaults, 'qwen', 'read-only', signal, 'qwen-coder');
  assert.match(await readFile(savedModel.args[3]!, 'utf8'), /qwen-coder/u);
  await savedModel.cleanup();
  await assert.rejects(createChatProfile(defaults, 'qwen', 'read-only', signal, 'bad\nmodel'),
    /Не получен каталог/u);

  status = 401;
  await assert.rejects(createChatProfile(withModel, 'qwen', 'read-only', signal), /HTTP 401/u);
  await assert.rejects(createChatProfile(parseChatOptions(['-p', 'qwen']), 'qwen', 'read-only', signal),
    /сервис отклонил API-ключ \(HTTP 401\)/u);

  delete process.env.QWEN_BASE_URL;
  process.env.QWEN_MODELS = 'qwen-plus';
  const selected = {
    ...parseChatOptions(['-p', 'qwen', '-m', 'qwen-plus']), grigdeskQwenService: 'qwencloud-token',
  };
  const inherited = await createChatProfile(selected, 'qwen', 'read-only', signal);
  const inheritedPatch = await readFile(inherited.args[3]!, 'utf8');
  assert.match(inheritedPatch, /https:\/\/token-plan\.maas\.qwencloudapi\.com/u);
  await inherited.cleanup();

  const explicit = await createChatProfile(
    { ...selected, qwenService: 'model-studio' }, 'qwen', 'read-only', signal,
  );
  const explicitPatch = await readFile(explicit.args[3]!, 'utf8');
  assert.match(explicitPatch, /https:\/\/dashscope-intl\.aliyuncs\.com/u);
  await explicit.cleanup();
});

test('чат читает обновление и отвечает на разрешение во время одного хода', async (t) => {
  const worker = `
    const { createInterface } = require('node:readline');
    const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
    let request;
    createInterface({ input: process.stdin }).on('line', (line) => {
      const value = JSON.parse(line);
      if (value.method === 'session/prompt') {
        request = value;
        send({ method: 'session/update', params: { sessionId: 'probe', update: { title: 'Пример' } } });
        send({ method: 'session/request_permission', id: 'ask', params: { sessionId: 'probe' } });
      } else if (value.id === 'ask') {
        send({ id: request.id, result: value.result });
      }
    });
  `;
  const updates: unknown[] = [];
  const client = openChatAcp({
    command: process.execPath, args: ['--input-type=commonjs', '-e', worker], cwd: process.cwd(),
    env: {},
    update: (params) => {
      updates.push(params);
    },
    approve: async (params) => ({ received: params.sessionId }),
  });

  t.after(() => client.close());

  assert.deepEqual(await client.request('session/prompt', {}), { received: 'probe' });
  assert.deepEqual(updates, [{ sessionId: 'probe', update: { title: 'Пример' } }]);
});
