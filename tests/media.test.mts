import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { mediaDescriptor, mediaRequest, mediaRoute } from '../src/launcher/media/catalog.ts';
import { runMedia, type MediaContext } from '../src/launcher/media/client.ts';
import { qwenEntries, qwenModel } from '../src/launcher/qwenCatalog.ts';

const token = mediaRoute('qwen', 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1')!;
const api = mediaRoute('qwen', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1')!;
const glm = mediaRoute('glm', 'api')!;
const mp4 = Buffer.from('000000206674797069736f6d00000001', 'hex');
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const result = 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/output?signature=test';

/**
 * Фикстура принимает только заранее записанные ответы. Считаем POST, проверяем
 * адрес отправки ключа и снимаем временную папку вместе с результатами.
 */
async function fixture(t: TestContext, route = token) {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-media-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const requests: { url: string; init: RequestInit }[] = [];
  const replies: Response[] = [];
  const summaries: string[] = [];
  const controller = new AbortController();
  const context: MediaContext = {
    route, key: 'stub-key', roots: [folder], folder, signal: controller.signal,
    confirm: async (summary) => {
      summaries.push(summary);
      return true;
    },
    fetcher: async (address, init = {}) => {
      const url = String(address);
      requests.push({ url, init });
      const reply = replies.shift();

      assert.ok(reply);
      return reply;
    },
    wait: async () => undefined,
  };

  t.after(() => {
    for (const { url, init } of requests) {
      assert.equal(init.redirect, 'error');
      assert.equal(new Headers(init.headers).get('authorization'),
        url.startsWith(route.api + '/') ? 'Bearer stub-key' : null);
    }
  });

  return { context, controller, requests, replies, summaries, folder };
}

test('Qwen использует объявленные параметры и паспорт только на своих адресах', () => {
  const id = 'qwen4-35b-a3b';
  const model = qwenModel(id, true);
  assert.equal(model.contextWindow, 1000000);
  assert.equal(model.maxTokens, 262144);
  assert.deepEqual(model.input, ['text', 'image']);
  assert.deepEqual(model.reasoningEfforts, { off: 'none', low: 'low', high: 'high', xhigh: 'xhigh' });
  assert.equal(qwenModel(id, false).reasoningEfforts, undefined);
  const override = qwenModel(id, true, {
    context_length: 64000, top_provider: { max_completion_tokens: 12000 },
    architecture: { input_modalities: ['text'] }, capabilities: { reasoning: { supported: false } },
  });
  assert.equal(override.contextWindow, 64000);
  assert.equal(override.maxTokens, 12000);
  assert.deepEqual(override.input, ['text']);
  assert.equal(override.reasoningEfforts, undefined);
  const data = [id, 'qwen-image-3.5', 'qwen-audio-4-live', 'happywan', 'qwen4-max', id]
    .map((id) => ({ id }));

  assert.deepEqual([...qwenEntries({ data: [
    ...data, { id: 'qwen5', architecture: { output_modalities: ['video'] } },
  ] }).keys()], [id, 'qwen4-max']);
});

test('режимы, модели и размеры отсекаются до разрешения', () => {
  assert.equal(mediaRoute('glm', 'coding-plan'), undefined);
  assert.equal(mediaRoute('qwen', 'https://proxy.invalid/v1'), undefined);
  assert.equal(mediaRoute('qwen', 'https://coding-intl.dashscope.aliyuncs.com/v1'), undefined);
  assert.equal(mediaDescriptor(glm, 'edit_image'), undefined);
  assert.equal(mediaDescriptor(glm, 'extend_video'), undefined);
  const prime = { model: 'happywan-prime', prompt: 'Море', size: '4K' };

  assert.equal(mediaRequest(api, 'generate_video', prime).size, '4K');
  assert.throws(() => mediaRequest(token, 'generate_video', prime));
  assert.throws(() => mediaRequest(token, 'generate_video', { ...prime, model: 'happywan' }));
  assert.throws(() => mediaRequest(glm, 'generate_video', { prompt: 'a', duration: 7 }));
  assert.throws(() => mediaRequest(api, 'generate_image', { prompt: 'a', folder: '/' }));
  assert.throws(() => mediaRequest(api, 'extend_video', { prompt: 'a' }));
});

test('Qwen edit_image передаёт картинки и маску, сохраняет результат без подписанной ссылки', async (t) => {
  const { context, requests, replies, folder, summaries } = await fixture(t);
  await writeFile(join(folder, 'a.png'), png);
  replies.push(Response.json({
    output: { choices: [{ message: { content: [{ image: result }] } }] },
  }), new Response(png));
  const answer = await runMedia(context, 'edit_image', {
    prompt: 'Море', images: ['a.png'], mask: 'a.png', transparent: true, size: '1024x1024',
  });

  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual(await readFile(answer.path), png);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0]!, /Token Plan.*\n.*a.png/u);
  assert.ok(!JSON.stringify(answer).includes('signature'));
  const body = JSON.parse(String(requests[0]!.init.body));

  assert.equal(body.parameters.size, '1024*1024');
  assert.equal(body.parameters.force_rgba, true);
  assert.equal(body.input.messages[0].content.length, 3);
  assert.equal(requests[1]!.url, result);
});

test('HappyWan продолжает локальный MP4 через OSS и опрашивает ровно один заказ', async (t) => {
  const { context, requests, replies, folder } = await fixture(t);
  await writeFile(join(folder, 'ocean.mp4'), mp4);
  replies.push(Response.json({ data: {
    upload_dir: 'dashscope-instant/test', upload_host: 'https://a.oss-cn-beijing.aliyuncs.com',
    signature: 's', policy: 'p', oss_access_key_id: 'id', x_oss_object_acl: 'private',
    x_oss_forbid_overwrite: 'true',
  } }), new Response(''), Response.json({ output: { task_id: 'test-1' } }),
  Response.json({ output: { task_status: 'RUNNING' } }),
  Response.json({ output: { task_status: 'SUCCEEDED', video_url: result } }), new Response(mp4));
  const answer = await runMedia(context, 'extend_video', {
    prompt: 'Продолжи в будущее', video: 'ocean.mp4', duration: 45, audio: true, size: '1080P',
  });

  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual(await readFile(answer.path), mp4);
  const body = JSON.parse(String(requests[2]!.init.body));
  assert.equal(body.parameters.reference_task_type, 'extend');
  assert.equal(body.parameters.duration, 45);
  assert.equal(body.parameters.audio, true);
  assert.match(body.input.media[0].url, /^oss:\/\//u);
  assert.equal(requests.filter(({ url }) => url.endsWith('/video-synthesis')).length, 1);
  assert.equal(requests.filter(({ url }) => url.endsWith('/tasks/test-1')).length, 2);
});

test('оба API Z.ai используют отдельные методы, ключ не передаётся хранилищу', async (t) => {
  const { context, replies, requests } = await fixture(t, glm);
  const url = 'https://cdn.bigmodel.cn/test';
  replies.push(Response.json({ data: [{ url }] }), new Response(png),
    Response.json({ id: 'v1' }), Response.json({ task_status: 'SUCCESS', video_result: [{ url }] }),
    new Response(mp4));

  assert.ok((await runMedia(context, 'generate_image', { prompt: 'one' })).ok);
  assert.ok((await runMedia(context, 'generate_video', { prompt: 'two', duration: 10 })).ok);
  assert.equal(requests[0]!.url, glm.api + '/images/generations');
  assert.equal(requests[2]!.url, glm.api + '/videos/generations');
  assert.equal(requests[3]!.url, glm.api + '/async-result/v1');
});

test('отказ, подмена пути и отмена исключают дальнейшую передачу', async (t) => {
  const { context, controller, replies, requests, folder } = await fixture(t);
  const prompt = 'test';

  assert.equal((await runMedia({ ...context, confirm: async () => false },
    'generate_image', { prompt })).ok, false);
  await symlink(folder, join(folder, 'link'));
  await writeFile(join(folder, 'file.png'), png);
  for (const file of ['../test', 'link/file.png']) {
    assert.equal((await runMedia(context, 'edit_image', { prompt, images: [file] })).ok, false);
  }
  assert.equal(requests.length, 0);
  replies.push(Response.json({ output: { task_id: 'task-1' } }));
  context.wait = async () => {
    controller.abort();
    controller.signal.throwIfAborted();
  };
  const failed = await runMedia(context, 'generate_video', { prompt });
  assert.ok(!failed.ok);
  assert.match(failed.error, /остановлено/u);
  assert.equal(requests.length, 1);
  assert.equal((await readdir(folder)).length, 2);
});

test('неизвестный CDN и ошибка после платного запроса не повторяют POST', async (t) => {
  const { context, replies, requests } = await fixture(t, glm);
  replies.push(Response.json({ data: [{ url: 'https://localhost/secret' }] }),
    new Response('stub-key', { status: 500 }));

  for (let i = 0; i < 2; i++) {
    const answer = await runMedia(context, 'generate_image', { prompt: 'a' });

    assert.ok(!answer.ok);
    assert.doesNotMatch(answer.error, /stub-key|secret/u);
  }
  assert.equal(requests.length, 2);
});
