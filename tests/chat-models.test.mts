import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  configChoice, middleEffort, readSelection, resolveChatOption, startupEffort, startupModel, writeSelection,
} from '../src/launcher/chatModels.ts';

const first = '["zai","glm-first"]';
const second = '["zai","glm-second"]';
const saved = { model: 'glm-second', effort: 'low' };
const items = (values: string[]) => values.map((value) => ({ value, name: value }));

/**
 * Группы моделей и плоские уровни имитируют ответ ACP. Для старта важен порядок
 * каталога, хотя служебная модель Harness стоит в нём второй.
 */
function config(currentValue = second, efforts = ['', 'low', 'medium', 'high']) {
  return [
    { id: 'model', currentValue, options: [{ options: items([first, second]) }] },
    { id: 'reasoning_effort', currentValue: 'high', options: items(efforts) },
  ];
}

test('новая сессия начинает с первой модели и medium, исчезнувшие настройки отбрасываются', () => {
  const unknown = { model: 'glm-removed', effort: 'low' };

  assert.equal(startupModel(config(), {}, {}, false), first);
  assert.equal(startupModel(config(), {}, unknown, false), first);
  assert.equal(startupEffort(config(first), {}, unknown, false), 'medium');
  assert.equal(startupEffort(config(second, ['medium', 'high']), {}, saved, false), 'medium');
  assert.equal(startupModel([], {}, saved, false), undefined);
  assert.equal(startupEffort([], {}, saved, false), undefined);
});

test('выбор учитывает модель, явные флаги, --last и --resume', () => {
  const flags = { model: 'glm-first', effort: 'high' };

  assert.equal(startupModel(config(first), {}, saved, false), second);
  assert.equal(startupEffort(config(), {}, saved, false), 'low');
  assert.equal(startupEffort(config(first), { model: 'glm-first' }, saved, false), 'medium');
  assert.equal(startupModel(config(first), {}, saved, true), undefined);
  assert.equal(startupEffort(config(), {}, saved, true), undefined);
  for (const resumed of [true, false]) {
    assert.equal(startupModel(config(), flags, saved, resumed), 'glm-first');
    assert.equal(startupEffort(config(first), flags, saved, resumed), 'high');
  }
});

test('при отсутствии medium используется середина активных уровней, у Qwen их может не быть', () => {
  assert.equal(middleEffort(items(['off', 'medium', 'high', 'max'])), 'medium');
  assert.equal(middleEffort(items(['off', 'low', 'high', 'max'])), 'high');
  assert.equal(middleEffort(items(['', 'off', 'high', 'max'])), 'high');
  assert.equal(middleEffort(items(['', 'high'])), 'high');
  assert.equal(middleEffort(items(['', 'off'])), undefined);
  assert.equal(middleEffort([]), undefined);
});

test('явно выбранный стандартный режим GLM и off восстанавливаются без подмены на medium', () => {
  const catalog = config(second, ['', 'off', 'medium', 'high']);
  const { choices } = configChoice(catalog, 'reasoning_effort');

  assert.equal(resolveChatOption('reasoning_effort', choices, 'default'), '');
  for (const effort of ['', 'off']) {
    assert.equal(startupEffort(catalog, {}, { ...saved, effort }, false), effort);
    assert.equal(startupEffort(catalog, { effort }, saved, false), effort);
  }
});

test('выбор разделён по исполнителям и заменяется атомарно без ключей и параметров сессии', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preferences-'));
  const original = process.env;

  process.env = { ...original, GRIGDESK_DEEPSEEK_HOME: dir };
  t.after(async () => {
    process.env = original;
    await rm(dir, { recursive: true, force: true });
  });

  const folder = join(dir, 'cli', 'preferences');
  const file = join(folder, 'glm.json');
  const glm = { model: 'glm-4.7', effort: '' };
  const deepseek = { model: 'deepseek-flash', effort: 'off' };
  const privateData = { ...glm, key: 'secret', cwd: '/project', resume: 'private' };
  assert.deepEqual(await readSelection('glm'), {});
  await Promise.all([
    writeSelection('glm', privateData), writeSelection('deepseek', deepseek),
    writeSelection('qwen', { model: 'qwen-plus' }),
  ]);
  assert.deepEqual(await readSelection('glm'), glm);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), glm);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await readSelection('qwen')).model, 'qwen-plus');
  await writeFile(file, '{');
  assert.deepEqual(await readSelection('glm'), {});
  await writeSelection('glm', saved);
  assert.deepEqual(await readSelection('glm'), saved);
  assert.deepEqual(await readSelection('deepseek'), deepseek);
  assert.deepEqual((await readdir(folder)).sort(), ['deepseek.json', 'glm.json', 'qwen.json']);
});
