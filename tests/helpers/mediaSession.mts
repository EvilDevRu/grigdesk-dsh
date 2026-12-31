import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';

import { openChatAcp } from '../../src/launcher/chatAcp.ts';
import { configChoice } from '../../src/launcher/chatModels.ts';
import { createChatProfile, parseChatOptions } from '../../src/launcher/chatProfile.ts';

/**
 * Проверяем собранный upstream через его публичный контракт tools. Локальный
 * сервер получает настоящий запрос модели, но никогда не создаёт платный заказ.
 */
export async function checkMediaSession(command: string, args: string[], cwd: string) {
  const calls: any[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];

    for await (const part of req) {
      parts.push(part);
    }

    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }

    calls.push(JSON.parse(Buffer.concat(parts).toString()));
    const stop = calls.length > 1;
    const delta = stop ? { content: 'Готово' } : {
      tool_calls: [{ index: 0, id: 'media1', type: 'function',
        function: { name: 'generate_image', arguments: JSON.stringify({ prompt: 'Море' }) } }],
    };

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [chunk, finish] of [[{ role: 'assistant' }, null], [delta, null],
      [{}, stop ? 'stop' : 'tool_calls']]) {
      res.write('data: ' + JSON.stringify({
        id: 'check', object: 'chat.completion.chunk', created: 1, model: 'qwen4-35b-a3b',
        choices: [{ index: 0, delta: chunk, finish_reason: finish }],
      }) + '\n\n');
    }

    res.end('data: [DONE]\n\n');
  });
  const saved = { ...process.env };
  const names: unknown[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    process.env.HOME = cwd;
    process.env.GRIGDESK_DEEPSEEK_HOME = cwd + '/media-home';
    process.env.QWEN_API_KEY = 'test-key';
    process.env.QWEN_MODELS = 'qwen4-35b-a3b,qwen4-max';
    delete process.env.QWEN_BASE_URL;
    const options = parseChatOptions(['-p', 'qwen', '--qwen-service', 'token-plan'], cwd);
    const profile = await createChatProfile(options, 'qwen', 'workspace-write', new AbortController().signal);
    const overlay = profile.args[3]!;
    const patches = JSON.parse(await readFile(overlay, 'utf8'));
    const provider = patches.at(-1).insert[0].config.providers.qwen;
    provider.baseURL = 'http://127.0.0.1:' + address.port + '/v1';
    await writeFile(overlay, JSON.stringify(patches));

    const peer = openChatAcp({
      command, args: [...args, ...profile.args], cwd, env: profile.env,
      update: () => undefined,
      approve: async () => ({ outcome: { outcome: 'cancelled' } }),
      media: async (params) => {
        names.push(params.name);
        return { ok: true, path: 'media-result.png' };
      },
    });

    try {
      await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const { sessionId, configOptions } = await peer.request('session/new', { cwd, mcpServers: [] });
      const choices = configChoice(configOptions, 'reasoning_effort').choices;

      assert.ok(choices.some(({ value }) => value === 'xhigh'), JSON.stringify(choices));
      await peer.request('session/set_config_option', {
        sessionId, configId: 'reasoning_effort', value: 'high',
      });
      const result = await peer.request('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: 'Нарисуй море' }],
      }, 45000);

      assert.equal(result.stopReason, 'end_turn');
      assert.equal(calls[0]?.reasoning_effort, 'high');
      assert.equal(calls[0]?.max_tokens, 262144);
      await peer.request('session/set_config_option', {
        sessionId, configId: 'reasoning_effort', value: 'off',
      });
      await peer.request('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: 'Ещё один ход' }],
      });
      assert.equal(calls.at(-1)?.reasoning_effort, 'none');
      assert.equal(calls.at(-1)?.max_tokens, 131072);
      const tools = calls[0].tools.map((tool: any) => tool.function.name);

      for (const name of ['generate_image', 'edit_image', 'generate_video', 'extend_video', 'read_image']) {
        assert.ok(tools.includes(name), name + ' отсутствует в запросе Harness');
      }
      assert.deepEqual(names, ['generate_image']);
      assert.match(JSON.stringify(calls[1].messages), /media-result\.png/u);
    } finally {
      await peer.close();
      await profile.cleanup();
    }
  } finally {
    for (const key of ['QWEN_API_KEY', 'QWEN_MODELS', 'QWEN_BASE_URL', 'HOME', 'GRIGDESK_DEEPSEEK_HOME']) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
    server.close();
    server.closeAllConnections();
  }
}
