import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { ESCAPE_TIMEOUT_MS, KeyDecoder, type Key } from '../src/launcher/tui/keys.ts';
import type { CommandCatalog, SkillCatalog } from '../src/launcher/tui/completion.ts';
import { createPanel } from '../src/launcher/tui/interaction.ts';
import { createTuiView } from '../src/launcher/tui/view.ts';
import { answerQuestions, permissionPanel, toolDisplay } from '../src/launcher/chatActions.ts';
import {
  TICK_MS, append, createScreen, diff, elapsedLabel, full, render, setInput, type ScreenModel,
} from '../src/launcher/tui/screen.ts';
import { inline, markdownBlocks } from '../src/launcher/tui/markdown.ts';
import { cells, clean, pad, wrap, wrapSegments } from '../src/launcher/tui/text.ts';

/** Каждый кадр обязан занимать ровно height строк по width колонок без escape в середине. */
function assertFrame(model: ScreenModel, width: number, height: number, now?: number) {
  const frame = render(model, width, height, now);

  assert.equal(frame.lines.length, height);

  for (const line of frame.lines) {
    assert.equal(cells(clean(line)), width, JSON.stringify(line));
  }

  return frame;
}

test('ширина, очистка и перенос учитывают двухколоночные символы и режут длинные слова', () => {
  assert.equal(cells('привет'), 6);
  assert.equal(cells('日本語'), 6);
  assert.equal(cells('a\u200bb'), 2);
  assert.equal(clean('\x1b[1mжирный\x1b[22m\r\n\x07текст\u0000'), 'жирный\nтекст');
  assert.deepEqual(wrap('aa bb cc', 5), ['aa bb', 'cc']);
  assert.deepEqual(wrap('abcdef', 3), ['abc', 'def']);
  assert.deepEqual(wrap('', 10), ['']);
  assert.deepEqual(wrap('日本語 テスト', 7), ['日本語', 'テスト']);
  assert.equal(pad('ab', 5), 'ab   ');
  assert.equal(pad('日本語', 5), '日本 ');
  assert.equal(cells('е\u0301👩‍💻🇷🇺'), 5);
  assert.deepEqual(wrap('日', 1), ['�']);
});

test('разметка выделяет текст, код, ссылки и сохраняет отступы списков', () => {
  const text = '**Жирный**: `x`, [**док**](https://example.org/a), https://example.org/b.';

  assert.deepEqual(inline(text, 'normal'), [
    { text: 'Жирный', style: 'normal', bold: true },
    { text: ': ', style: 'normal' },
    { text: 'x', style: 'code' },
    { text: ', ', style: 'normal' },
    { text: 'док', style: 'link', bold: true, href: 'https://example.org/a' },
    { text: ', ', style: 'normal' },
    { text: 'https://example.org/b', style: 'link', href: 'https://example.org/b' },
    { text: '.', style: 'normal' },
  ]);
  assert.deepEqual(inline('`ещё печатается', 'normal'), [{ text: 'ещё печатается', style: 'code' }]);
  assert.deepEqual(inline('[ссылка](file:///a)', 'normal'), [{ text: 'ссылка', style: 'link' }]);
  assert.deepEqual(inline('(https://example.org/a(b)).', 'normal').map(({ text }) => text), [
    '(', 'https://example.org/a(b)', ').',
  ]);

  const parsed = markdownBlocks('# Файлы\n  - путь\n    1. имя\n```sh\n  echo **\n```', 'normal', false);
  const paragraphs = parsed.flatMap((block) => 'paragraphs' in block ? block.paragraphs : []);

  assert.deepEqual(paragraphs.map(({ segments }) => segments.map(({ text }) => text).join('')),
    ['Файлы', '  • путь', '    1. имя']);
  assert.deepEqual(paragraphs.map(({ indent }) => indent), [0, 4, 7]);
  assert.equal(paragraphs[0]?.segments[0]?.style, 'heading');
  assert.deepEqual(parsed.at(-1), { kind: 'code', language: 'sh', lines: ['  echo **'] });
  assert.deepEqual(inline('*Курсив*, snake_case и _ещё_', 'normal'), [
    { text: 'Курсив', style: 'normal', italic: true },
    { text: ', snake_case и ', style: 'normal' },
    { text: 'ещё', style: 'normal', italic: true },
  ]);
});

test('перенос сохраняет широкие графемы, оформление и адрес ссылки на каждой строке', () => {
  const block = markdownBlocks('  - [日本語👩‍💻](https://example.org)', 'normal', false)[0]!;

  assert.equal(block.kind, 'text');
  const { segments, indent } = block.paragraphs[0]!;
  const rows = wrapSegments(segments, 8, indent);

  assert.deepEqual(rows.map((row) => row.map(({ text }) => text).join('')), ['  • 日本', '    語👩‍💻']);
  assert.deepEqual(rows.map((row) => row.find(({ style }) => style === 'link')?.href),
    ['https://example.org/', 'https://example.org/']);
  assert.deepEqual(wrapSegments(inline('**Ж**`日`', 'normal'), 2), [
    [{ text: 'Ж', style: 'normal', bold: true }], [{ text: '日', style: 'code' }],
  ]);
  assert.deepEqual(wrapSegments(inline('е**\u0301**ж', 'normal'), 1), [
    [{ text: 'е\u0301', style: 'normal' }], [{ text: 'ж', style: 'normal' }],
  ]);
});

test('декодер собирает стрелки из кусков, различает Ctrl, Enter, вставку и колесо', () => {
  const decoder = new KeyDecoder();

  assert.deepEqual(decoder.push('\x1b'), [], 'неполная последовательность ждёт продолжения');
  assert.deepEqual(decoder.push('[A'), [{ kind: 'up' }]);
  assert.deepEqual(decoder.push('\x1bп'), [], 'Alt+буква не стирает черновик');
  assert.deepEqual(decoder.push('\x1b[B\x1bOC\x1b[3~\x1b[5~\x1b[6~\x1b[H\x1b[F'), [
    { kind: 'down' }, { kind: 'right' }, { kind: 'delete' }, { kind: 'pageUp' }, { kind: 'pageDown' },
    { kind: 'home' }, { kind: 'end' },
  ]);
  assert.deepEqual(decoder.push('\r\u007f\t\x03\x04\x1b'), [
    { kind: 'enter' }, { kind: 'backspace' }, { kind: 'tab' }, { kind: 'ctrl', key: 'c' },
    { kind: 'ctrl', key: 'd' },
  ]);
  assert.deepEqual(decoder.push('\x1b'), [{ kind: 'ctrl', key: 'escape' }],
    'Esc закрывается следующим байтом: второй Esc — Alt+Esc');
  assert.deepEqual(decoder.push('x'), []);
  assert.deepEqual(decoder.push('\x1b\r\x1b[13;3u'), [{ kind: 'newline' }, { kind: 'newline' }]);
  assert.deepEqual(decoder.push('\x1b[99;5u\x1b[27;5;99~\x1b[99;5:1u\x1b[99;5:3u'), [
    { kind: 'ctrl', key: 'c' }, { kind: 'ctrl', key: 'c' }, { kind: 'ctrl', key: 'c' },
  ]);
  assert.deepEqual(decoder.push('\x1b[1;'), []);
  assert.deepEqual(decoder.push('\x03'), [{ kind: 'ctrl', key: 'c' }]);
  assert.deepEqual(decoder.push('\x1b[200~ста\nрая\x1b[201~x'), [{ kind: 'paste', value: 'ста\nрая' },
    { kind: 'text', value: 'x' }]);
  assert.deepEqual(decoder.push('\x1b[<0;10;'), []);
  assert.deepEqual(decoder.push('5M\x1b[<0;10;5m\x1b[<68;10;5M\x1b[<65;11;6M\x1b[15~\x1b[I'), [
    { kind: 'pointer', action: 'press', column: 10, row: 5 },
    { kind: 'pointer', action: 'up', column: 10, row: 5 },
    { kind: 'pointer', action: 'down', column: 11, row: 6 },
  ]);
});

test('одиночный Esc дозревает по таймауту через onFlush; dispose снимает таймер', async () => {
  const track = (decoder: KeyDecoder) => {
    const flushes: Key[][] = [];

    decoder.onFlush((keys) => flushes.push(keys));

    return flushes;
  };
  const alone = new KeyDecoder();
  const torn = new KeyDecoder();
  const disposed = new KeyDecoder();
  const [aloneFlushed, tornFlushed, disposedFlushed] = [alone, torn, disposed].map(track);

  assert.deepEqual(alone.push('\x1b'), []);
  assert.deepEqual(torn.push('\x1b['), [], 'обрывок CSI ждёт продолжения');
  assert.deepEqual(disposed.push('\x1b'), []);
  disposed.dispose();
  await new Promise((resolve) => setTimeout(resolve, ESCAPE_TIMEOUT_MS + 20));
  assert.deepEqual(aloneFlushed, [[{ kind: 'ctrl', key: 'escape' }]],
    'Esc закрывает модалку без лишней клавиши');
  assert.deepEqual(tornFlushed, [[]], 'обрывок не превращается в Escape');
  assert.deepEqual(disposedFlushed, [], 'после dispose таймер не будит ввод');
});

test('кадр держит поле и навигацию на экране при длинном вводе и в узком окне', () => {
  const model = createScreen('DeepSeek · glm-5.3');

  append(model, 'привет', 'user');
  append(model, '· Bash(ls)\nответ модели');
  setInput(model, 'строка ввода');

  const frame = assertFrame(model, 20, 10);

  // Заголовок, разделитель и подсказка на своих местах; текст не потерян.
  // Заголовок на 20 колонок обрезается по границе без выхода за кадр.
  assert.match(clean(frame.lines[0]!), /DSH · DeepSeek/u);
  assert.match(clean(frame.lines.join('\n')), /›  привет[\s\S]*ответ модели/u);
  assert.doesNotMatch(clean(frame.lines.join('\n')), /[╭╮│╰╯]/u);
  assert.equal(frame.cursor?.row, 9);
  assert.equal(frame.cursor?.column, cells('› строка ввода') + 1);

  // Модальный список заменяет область транскрипции и прячет курсор.
  model.modal = {
    title: 'Модель', items: ['deepseek-flash', 'deepseek-v4-pro'], selected: 1, offset: 0,
  };
  const modal = assertFrame(model, 24, 12);

  assert.equal(modal.cursor, null);
  const picture = clean(modal.lines.join('\n'));

  assert.match(picture, /Модель[\s\S]*› 2\. deepseek-v4-pro[\s\S]*Enter Esc/u);
  assert.deepEqual(modal.select, { row: 3, left: 1, right: 24, first: 0, count: 2 });
  assert.equal(assertFrame(model, 1, 1).select?.count, 1);

  // Длинный черновик не закрывает подсказку, курсор виден и до, и после переноса.
  model.modal = null;
  model.scroll = 0;
  const scrolled = assertFrame(model, 8, 6);

  assert.doesNotMatch(clean(scrolled.lines.join('\n')), /ответ модели/u);
  setInput(model, '日本ский текст '.repeat(20));
  const tail = assertFrame(model, 14, 6);

  assert.equal(tail.cursor?.row, 5);
  assert.ok(tail.input && tail.input.lines[0]!.start > 0);
  setInput(model, model.input, 0);
  assert.equal(assertFrame(model, 14, 6).input?.lines[0]!.start, 0);
  assert.equal(assertFrame(model, 1, 1).cursor?.column, 1);
});

test('узкий терминал сохраняет модель, уровень и доступ, широкий также показывает исполнителя', () => {
  const screen = createScreen('Терминальный чат');

  screen.status = {
    provider: 'DeepSeek', model: 'deepseek-v4-pro', effort: 'max',
    directory: '~/Workspace/DSH', access: 'Только чтение',
  };
  screen.editing = true;
  const wide = clean(assertFrame(screen, 90, 14).lines.at(-2)!);
  const narrow = clean(assertFrame(screen, 44, 14).lines.at(-2)!);

  assert.match(wide, /DeepSeek · deepseek-v4-pro · max · ~\/Workspace\/DSH · Только чтение/u);
  assert.match(narrow, /deepseek-v4-pro · max · Только чтение/u);
});

test('цвет и NO_COLOR сохраняют ту же геометрию истории, композера и футера', () => {
  const model = createScreen('Терминальный чат');
  const previous = process.env.NO_COLOR;

  try {
    process.env.NO_COLOR = '1';
    assert.equal(createScreen().color, false);
  } finally {
    if (previous === undefined) {
      delete process.env.NO_COLOR;
    } else {
      process.env.NO_COLOR = previous;
    }
  }

  model.color = true;
  model.status = { model: 'glm', effort: 'high', directory: '~/репозиторий' };
  model.task = 'Текущая задача';
  model.warning = 'Разрешение';
  append(model, 'запрос', 'user');
  append(model, '**Ответ** и `ls` с [ссылкой](https://example.org)');
  append(model, 'Готово · 2м 4с', 'dim');
  const frame = assertFrame(model, 100, 13);
  const colored = frame.lines.join('\n');

  assert.match(colored, /\x1b\[1;38;2;224;229;237;48;2;39;40;43m›/u);
  assert.match(colored, /\x1b\[1;38;2;224;229;237mОтвет/u);
  assert.match(colored, /\x1b\[38;2;203;166;102mls/u);
  assert.match(colored, /\x1b\[4;38;2;97;175;239mссылкой/u);
  assert.match(colored, /\x1b\[38;2;229;192;123m⚠ Разрешение/u);
  assert.match(colored, /\x1b\[38;2;155;166;182;48;2;30;31;34mСпроси что угодно…/u);

  model.color = false;
  const plain = assertFrame(model, 100, 13);
  const picture = plain.lines.join('\n');

  assert.doesNotMatch(picture, /\x1b|\*\*|`|https:/u);
  assert.deepEqual(plain.lines, frame.lines.map(clean));
  assert.deepEqual(plain.cursor, frame.cursor);
  assert.match(picture, /›  запрос *\n +\n *•  Ответ и ls с ссылкой/u);
  assert.match(picture, /› Спроси что угодно… +\n +\n/u);
  assert.match(plain.lines.at(-1)!, /glm · high · ~\/репозиторий · Текущая задача +⚠ Разрешение/u);
});

test('композер показывает до пяти строк и подстраивает курсор под явные переводы', () => {
  const model = createScreen();

  setInput(model, 'одна\n日本\nтри\nчетыре\nпять\nшесть');
  const frame = assertFrame(model, 80, 16);

  assert.deepEqual(frame.input?.lines.map(({ text }) => text), ['日本', 'три', 'четыре', 'пять', 'шесть']);
  assert.deepEqual(frame.cursor, { row: 14, column: 10 });
  setInput(model, model.input, 7);
  assert.equal(assertFrame(model, 80, 16).cursor?.column, 9);
});

test('строка активности: spinner и счётчик идут без событий, узкое окно теряет только счётчик', () => {
  const model = createScreen('Терминальный чат');

  // Строка композера: в широком окне после неё лежит ещё линия поля, в узком — сразу футер.
  const composer = (width: number, height: number, now?: number) => {
    const frame = assertFrame(model, width, height, now);

    return frame.lines[frame.lines.length - 2 - Number(width >= 32 && height >= 7)]!;
  };

  model.editing = false;
  assert.match(clean(composer(40, 10)), /│ Ожидание…/u);
  assert.equal(elapsedLabel(-5), '0с');
  assert.equal(elapsedLabel(59_999), '59с');
  assert.equal(elapsedLabel(65_000), '1м 5с');

  model.busy = { text: 'Ответ модели…', since: 1000 };
  assert.match(clean(composer(40, 10, 1000)), /│ ⠋ Ответ модели… +0с/u);
  assert.match(clean(composer(40, 10, 1000 + TICK_MS)), /│ ⠙ Ответ модели… +0с/u);
  assert.match(clean(composer(40, 10, 1000 + 12_000)), /│ ⠋ Ответ модели… +12с/u);
  assert.match(clean(composer(40, 10, 1000 + 65_000)), /│ ⠹ Ответ модели… +1м 5с/u);

  // Смена фазы не перезапускает счётчик: момент начала хода тот же.
  model.busy.text = 'Выполняет bash…';
  assert.match(clean(composer(40, 10, 1000 + 2000)), /│ ⠹ Выполняет bash… +2с/u);

  // В узком окне счётчик уходит первым, фаза остаётся.
  assert.doesNotMatch(clean(composer(20, 10, 1000 + 2000)), /\dс/u);
  assert.match(clean(composer(20, 10, 1000 + 2000)), /⠹ Выполняет bash…/u);
  assert.match(clean(composer(24, 10, 1000 + 2000)), /⠹ Выполняет bash… +2с/u);

  // Кадр spinner окрашен акцентом на подложке композера.
  model.color = true;
  assert.match(composer(40, 10, 1000 + 2000), /\x1b\[38;2;97;175;239;48;2;30;31;34m⠹\x1b\[0m/u);
});

test('таблица, цитата и код сохраняют структуру и ширину на разных терминалах', () => {
  const model = createScreen();
  const answer = [
    '## Проверка',
    '| Поле | Итог |',
    '| :--- | ---: |',
    '| `a|b` | ✓ |',
    '| Путь \\| имя | [журнал](https://example.org) |',
    '> *Уточнение*',
    '```ts',
    '  const value = "// строка"; // комментарий',
    '```',
  ].join('\n');

  model.color = true;
  append(model, answer);
  append(model, '```sh\n  echo *буквально*\n```', 'normal', true);

  const wide = assertFrame(model, 80, 25).lines.join('\n');
  const plain = clean(wide);

  assert.match(plain, /Проверка *\n +\n *╭─+┬─+╮/u);
  assert.match(plain, /│ a\|b +│ +✓ │/u);
  assert.match(plain, /│ Путь \| имя +│ журнал │/u);
  assert.match(plain, /╰─+┴─+╯ *\n +\n *│  Уточнение/u);
  assert.match(wide, /\x1b\[3;38;2;224;229;237;48;2;45;41;38mУточнение/u);
  assert.match(wide, /\x1b\[38;2;197;168;238;48;2;30;36;46mconst/u);
  assert.match(wide, /\x1b\[38;2;155;166;182;48;2;30;36;46m\/\/ комментарий/u);
  assert.match(plain, /│    const value = "\/\/ строка"; \/\/ комментарий/u);
  assert.match(plain, /```sh *\n *echo \*буквально\* *\n *```/u);

  const narrow = clean(assertFrame(model, 14, 40).lines.join('\n'));

  assert.match(narrow, /Поле · a\|b/u);
  assert.match(narrow, /Итог · журнал/u);

  for (const width of [1, 7, 15, 27, 29, 32, 45, 112, 180]) {
    const decorated = assertFrame(model, width, 45);
    const bare = assertFrame({ ...model, color: false }, width, 45);

    assert.deepEqual(bare.lines, decorated.lines.map(clean));
  }
});

test('текст отделён от размышления и группы действий, а соседние действия идут подряд', () => {
  const model = createScreen();
  const thought = {
    tool: { name: 'Размышление', command: '', status: '', output: 'Строка 1\nСтрока 2' },
    expanded: false,
  };
  const read = { name: 'read', command: 'README.md', status: 'completed', output: 'OK' };

  append(model, 'Список\n- Первый\n- Второй\n');
  append(model, ' \n');
  model.entries.push(thought);
  append(model, 'Продолжение');
  model.entries.push({ tool: read, expanded: false }, { tool: read, expanded: false });
  model.entries.push({ tool: { ...read, status: 'failed' }, expanded: false });
  append(model, 'Итог');

  for (const width of [22, 56, 120]) {
    for (const expanded of [false, true]) {
      thought.expanded = expanded;
      const frame = assertFrame(model, width, 28);
      const lines = frame.lines.map((line) => clean(line).trim());
      const [header, group, failure] = frame.tools!;
      const index = header!.row - 1;

      assert.equal(header!.block, thought);
      assert.match(lines[index]!, /Размышление/u);
      assert.equal(lines[index - 1], '');
      assert.match(lines[index - 2]!, /Второй$/u);

      const end = index + (expanded ? 2 : 0);

      assert.equal(lines[end + 1], '');
      assert.match(lines[end + 2]!, /Продолжение$/u);
      assert.equal(lines[end + 3], '');
      assert.equal(group!.row - 1, end + 4);
      assert.equal(failure!.row, group!.row + 1);
      assert.equal(lines[failure!.row], '');
      assert.match(lines[failure!.row + 1]!, /Итог$/u);
    }
  }
});

test('длинная команда раскрывается целиком, а статус и счётчик видны в одной строке', () => {
  const model = createScreen();
  const block = { tool: {
    name: 'bash', command: 'echo первая\necho вторая с длинным концом', status: 'completed', output: 'готово',
  }, expanded: false };

  model.entries.push(block);

  const collapsed = assertFrame(model, 42, 16);
  const [area] = collapsed.tools!;

  assert.equal(collapsed.tools?.length, 1);
  assert.match(clean(collapsed.lines[area!.row - 1]!), /✓ bash  echo первая… +▸ 1 строка/u);
  assert.equal(area!.right, 40);
  assert.doesNotMatch(clean(collapsed.lines.join('\n')), /длинным концом|готово/u);

  block.expanded = true;
  const expanded = clean(assertFrame(model, 42, 16).lines.join('\n'));

  assert.match(expanded, /✓ bash .+▾ 1 строка/u);
  assert.match(expanded, /│    echo первая +\n *│    echo вторая с длинным концом +\n[\s\S]*│    готово/u);
});

test('diff печатает только изменившиеся строки, первый кадр и смена высоты — полностью', () => {
  const model = createScreen('T');

  const first = render(model, 10, 4);

  assert.ok(full(first).startsWith('\x1b[H'));
  assert.equal(diff(null, first), full(first));

  append(model, 'b');
  const second = render(model, 10, 4);
  const output = diff(first.lines, second);

  assert.match(output, /\x1b\[2;1H\x1b\[K/u);
  assert.equal(output.includes('\x1b[1;1H'), false);
  assert.match(diff(first.lines, render({ ...model, modal: null }, 10, 5)), /^\x1b\[H/u);
});

class FakeTty extends PassThrough {
  isTTY = true;
  columns = 80;
  rows = 12;
  raw: boolean | null = null;

  setRawMode(mode: boolean): this {
    this.raw = mode;

    return this;
  }
}

/** Даёт контроллеру отрисоваться: schedule идёт через setImmediate. */
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('view: кадр в alternate screen, выбор стрелками, ввод Enter, Ctrl+C → interrupt', async () => {
  const { createTuiView } = await import('../src/launcher/tui/view.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  const stop = new AbortController();
  let interrupts = 0;
  let output = '';

  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });

  const view = createTuiView({
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    signal: stop.signal, onInterrupt: () => {
      interrupts += 1;
    }, title: 'DeepSeek Harness',
  });

  assert.ok(stdin.raw, 'raw mode включён');
  assert.ok(output.includes('\x1b[?1049h'), 'alternate screen');
  assert.ok(output.includes('\x1b[?2004h'), 'вставка объявлена терминалу');

  view.print('привет', 'user');
  view.hint('подсказка');
  await settle();
  assert.match(clean(output), /›  привет[\s\S]*подсказка/u);

  // Модальный список: вторая стрелка вниз + Enter выбирает третий пункт.
  const picking = view.pick('Модель', [
    { value: 'a', name: 'Модель A' }, { value: 'b', name: 'Модель B' }, { value: 'c', name: 'Модель C' },
  ], 'a');

  await settle();
  assert.match(clean(output), /› 1\. Модель A[\s\S]*Модель B[\s\S]*Модель C/u);
  let redraw = output.length;

  stdin.write('\x1b[B');
  await settle();
  assert.match(clean(output.slice(redraw)), /› 2\. Модель B/u);
  assert.doesNotMatch(clean(output.slice(redraw)), /› 1\. Модель A/u);
  redraw = output.length;
  stdin.write('\x1b[6~');
  await settle();
  assert.match(clean(output.slice(redraw)), /› 3\. Модель C/u, 'PgDn перемещает выбор');
  stdin.write('\x1b[<0;8;2M\x1b[<0;8;2m');
  await settle();
  stdin.write('\x1b[<0;8;4M\x1b[<0;8;4m');
  assert.equal(await picking, 'b', 'клик по заголовку пропускается, а клик по строке выбирает её');

  // Ввод текста: Backspace и вставка; Enter закрывает ask.
  const answer = view.ask('Разрешить один раз? [y/N]');

  stdin.write('d');
  stdin.write('\u007f');
  stdin.write('\x1b[200~да\x1b[201~');
  await settle();
  const timeout = new Promise((resolve) => setTimeout(() => resolve('таймаут'), 50));

  assert.equal(await Promise.race([answer, timeout]), 'таймаут', 'Enter ещё не нажат');
  stdin.write('\r');
  assert.equal(await answer, 'да');
  await settle();
  assert.match(clean(output), /› да/u);

  const edited = view.ask('');

  stdin.write('а👩‍💻в\x1bOH\x1b[C\x1b[3~');
  await settle();
  stdin.write('\x1b[<0;8;10M\x1b[<0;8;10mб\x1bOF!\r');
  assert.equal(await edited, 'абв!', 'Delete убирает целый эмодзи, клик и End меняют позицию вставки');
  await settle();
  assert.match(clean(output), /›  абв!/u, 'отправленный запрос остаётся виден в истории');
  const recalled = view.ask('');

  stdin.write('\x1b[A\r');
  assert.equal(await recalled, 'абв!', 'стрелка вверх возвращает отправленный запрос');

  // Ctrl+D выходит только при пустом вводе вне модального списка; модальное окно его поглощает.
  const again = view.pick('Ещё', [{ value: 'x', name: 'X' }]);

  stdin.write('\x04');
  await settle();
  assert.equal(interrupts, 0, 'Ctrl+D в модальном окне не закрывает чат');
  stdin.write('\x1b');
  assert.equal(await again, undefined, 'Esc закрывает список без выбора');
  stdin.write('\x04');
  assert.equal(interrupts, 1, 'Ctrl+D при пустом вводе передаётся чату');

  // Ctrl+C без активного вопроса передаётся чату; закрытие возвращает терминал.
  stdin.write('\x03');
  assert.equal(interrupts, 2);
  view.close();
  assert.equal(stdin.raw, false);
  assert.ok(output.includes('\x1b[?1049l'), 'alternate screen выключен');
  assert.ok(output.includes('\x1b[?2004l'), 'вставка возвращена оболочке');
  stop.abort();
});

test('view: колесо удерживает место в истории, части ответа складываются в строку', async (t) => {
  const { createTuiView } = await import('../src/launcher/tui/view.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  let output = '';

  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });

  const view = createTuiView({
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    signal: new AbortController().signal, onInterrupt: () => {},
  });
  t.after(() => view.close());
  view.print(Array.from({ length: 30 }, (_, index) => `Строка ${index + 1}`).join('\n'));
  await settle();
  output = '';
  stdin.write('\x1b[<64;10;5M');
  await settle();
  assert.match(clean(output), /Строка 22[\s\S]*Строка 27[\s\S]*к новым сообщениям/u);

  output = '';
  view.stream('Часть ');
  view.stream('ответа');
  await settle();
  assert.doesNotMatch(clean(output), /Часть ответа/u);
  stdin.write('\x1b[6~');
  await settle();
  assert.match(clean(output), /Часть ответа/u);
});

test('view: Enter и клик меняют только выбранный блок, Enter в поле отправляет черновик', async (t) => {
  const { createTuiView } = await import('../src/launcher/tui/view.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  let output = '';

  stdout.rows = 18;
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });

  const view = createTuiView({
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    signal: new AbortController().signal, onInterrupt: () => {},
  });
  t.after(() => view.close());

  const shell = { name: 'bash', command: 'echo привет', status: 'in_progress', output: '' };
  const running = view.tool(shell);
  view.tool({ name: 'read', command: '', status: 'failed', output: 'ошибка чтения' });
  view.stream('Часть **ответа');
  view.tool({ ...shell, status: 'completed', output: 'первая\nвторая' }, running);
  view.stream('** модели');
  const pending = view.ask('');
  await settle();
  assert.match(clean(output), /✓ bash  echo привет +▸ 2 строки/u);
  assert.match(clean(output), /✗ read +▸ 1 строка[\s\S]*Часть ответа модели/u);
  assert.doesNotMatch(clean(output), /первая|вторая|ошибка чтения|\*\*/u);

  output = '';
  stdin.write('\t\r');
  await settle();
  assert.equal(running.expanded, true);
  assert.match(clean(output), /▐ ✓ bash +echo привет +▾ 2 строки[\s\S]*первая[\s\S]*вторая/u);
  assert.doesNotMatch(clean(output), /ошибка чтения/u);
  stdin.write('\x1b[<0;7;3M');
  await settle();
  assert.equal(running.expanded, false);

  stdin.write('строка\x1b\rещё\r');
  assert.equal(await pending, 'строка\nещё');
});

test('close с сообщением пишет ошибку в основной экран после выхода из alternate screen', async () => {
  const { createTuiView } = await import('../src/launcher/tui/view.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  let output = '';

  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });

  const view = createTuiView({
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    signal: new AbortController().signal, onInterrupt: () => {},
  });

  // Кадр print перед close отбрасывается: alternate screen всё равно гаснет в тот же тик.
  view.print('Ошибка чата · потерянный кадр');
  view.close('Ошибка чата · ENOENT');
  await settle();

  const leave = output.indexOf('\x1b[?1049l');

  assert.ok(leave >= 0, 'alternate screen выключен');
  assert.equal(stdin.raw, false);
  assert.ok(output.slice(leave).includes('Ошибка чата · ENOENT\n'), 'сообщение видно в терминале');
  assert.ok(!output.slice(0, leave).includes('ENOENT'), 'ошибка не рисуется в гаснущем экране');
  assert.ok(!output.includes('потерянный кадр'), 'отложенный кадр после close не рисуется');
});

test('view: активность тикает сама, смена фазы хранит время, вопрос и close глушат такты', async (t) => {
  const { createTuiView } = await import('../src/launcher/tui/view.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  const intervals = t.mock.method(globalThis, 'setInterval');
  let now = 1000;

  t.mock.method(performance, 'now', () => now);
  let output = '';
  const pause = () => new Promise((resolve) => setTimeout(resolve, TICK_MS * 2 + 120));

  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });

  const view = createTuiView({
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    signal: new AbortController().signal, onInterrupt: () => {},
  });

  t.after(() => view.close());

  // Ход начинается после отправки запроса: поле закрывается, строка активности приходит на его место.
  const pending = view.ask('');
  stdin.write('задача\r');
  assert.equal(await pending, 'задача');
  view.busy('Ответ модели…');
  await settle();
  assert.match(clean(output), /[⠋⠙⠹⠸⠼⠴] Ответ модели… +\dс/u);

  // Ни ввода, ни событий ACP: кадр меняется только собственным тактом.
  let redraw = output.length;
  now += TICK_MS;
  await pause();
  assert.ok(output.length > redraw, 'такт перерисовал строку активности без внешних событий');
  assert.match(clean(output.slice(redraw)), /[⠙⠹⠸⠼⠴] Ответ модели…/u, 'кадр spinner сменился');

  now = 8000;
  view.busy('Выполняет bash…');
  await settle();
  assert.match(clean(output.slice(redraw)), /[⠋⠙⠹⠸⠼⠴] Выполняет bash… +7с/u);

  redraw = output.length;
  view.busy(null);
  await settle();
  assert.match(clean(output.slice(redraw)), /Ожидание…/u, 'строка активности снята');
  redraw = output.length;
  await pause();
  assert.equal(output.length, redraw, 'после busy(null) тактов больше нет');

  // Вопрос или разрешение занимают поле: строка активности скрыта, такту нечего перерисовывать.
  view.busy('Ответ модели…');
  const held = view.ask('');
  held.catch(() => {});
  await settle();
  assert.equal(intervals.mock.callCount(), 2, 'второй ход завёл свой такт');
  redraw = output.length;
  await pause();
  assert.equal(output.length, redraw, 'пока поле занято вводом, такты ничего не пишут');

  // Закрытый экран тактов не заводит: второй интервал создал второй busy, третьего нет.
  view.close();
  view.busy('Ответ модели…');
  await settle();
  assert.equal(intervals.mock.callCount(), 2);
});

test('runTerminalChat: ошибка профиля видна в терминале после закрытия TUI, код выхода 1', async () => {
  const { runTerminalChat } = await import('../src/launcher/terminalChat.ts');
  const { parseChatOptions } = await import('../src/launcher/chatProfile.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  let output = '';

  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });

  // Чат читает process.stdin/stdout напрямую: на время проверки подменяем их фейковым tty.
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, 'stdout');
  const savedKey = process.env.DEEPSEEK_API_KEY;

  delete process.env.DEEPSEEK_API_KEY;
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });

  try {
    const options = {
      ...parseChatOptions([]), provider: 'deepseek' as const, mode: 'read-only' as const, cwd: process.cwd(),
    };

    assert.equal(await runTerminalChat(options, []), 1);
  } finally {
    if (stdinDescriptor) {
      Object.defineProperty(process, 'stdin', stdinDescriptor);
    }

    if (stdoutDescriptor) {
      Object.defineProperty(process, 'stdout', stdoutDescriptor);
    }

    if (savedKey === undefined) {
      delete process.env.DEEPSEEK_API_KEY;
    } else {
      process.env.DEEPSEEK_API_KEY = savedKey;
    }
  }

  await settle();

  const leave = output.indexOf('\x1b[?1049l');

  assert.ok(leave >= 0, 'alternate screen выключен');
  assert.ok(output.slice(leave).includes('Ошибка чата · Для DeepSeek задайте DEEPSEEK_API_KEY.\n'));
  assert.ok(!output.slice(0, leave).includes('Ошибка чата'), 'ошибка не остаётся в погасшем экране');
});

test('runTerminalChat: инструмент, разрешение и восстановленный запрос', { timeout: 8000 }, async (t) => {
  const { runTerminalChat } = await import('../src/launcher/terminalChat.ts');
  const { parseChatOptions } = await import('../src/launcher/chatProfile.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  const home = await mkdtemp(join(tmpdir(), 'dsh-tui-'));
  const savedIn = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const savedOut = Object.getOwnPropertyDescriptor(process, 'stdout')!;
  const savedEnv = process.env;
  let finishUpdate!: (response: Response) => void;
  const updateResponse = new Promise<Response>((resolve) => {
    finishUpdate = resolve;
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => (
    url.startsWith('https://registry.npmjs.org/') ? updateResponse : Response.json({
      format: 1, tag: 'v1.1.0', assets: [{ file: 'dsh-linux-x64', packageId: '2'.repeat(64) }],
    })
  ));
  let output = '';

  stdout.columns = 120;
  stdout.rows = 24;
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
  process.env = {
    ...savedEnv, DEEPSEEK_API_KEY: 'тестовый-ключ', GRIGDESK_DEEPSEEK_HOME: home, GRIGDESK_DSH_CACHE: home,
  };

  const worker = `
    import { createInterface } from 'node:readline';
    const sessionId = 'тест';
    const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    const update = (sessionUpdate, data, active = sessionId) => send({
      method: 'session/update', params: { sessionId: active, update: { sessionUpdate, ...data } },
    });
    const configOptions = [
      { id: 'model', currentValue: 'test-model' }, { id: 'reasoning_effort', currentValue: 'high' },
    ];
    let prompt;
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      const { method, id } = message;
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1 } });
      } else if (method === 'session/new') {
        send({ id, result: { sessionId, configOptions } });
      } else if (method === 'session/resume') {
        update('user_message_chunk', { content: { text: 'Сохранённый запрос **как есть**' } },
          message.params.sessionId);
        const old = '["deepseek-official","deepseek-v4-flash"]';
        const flash = '["deepseek-official","deepseek-flash"]';
        configOptions[0] = {
          id: 'model', currentValue: old, options: [{ value: old }, { value: flash }],
        };
        send({ id, result: { configOptions } });
      } else if (method === 'session/set_config_option') {
        configOptions[0].currentValue = message.params.value;
        send({ id, result: { configOptions } });
      } else if (method === 'session/close') {
        send({ id, result: {} });
      } else if (method === 'session/prompt') {
        prompt = id;
        update('agent_thought_chunk', {
          messageId: 'мысль', content: { text: 'Сначала **проверяю**\\nзатем отвечаю.' },
        });
        for (const text of [' Целиком тестовый-ключ, части тест', 'овый-', 'ключ.']) {
          update('agent_thought_chunk', { messageId: 'мысль', content: { text } });
        }
        update('tool_call', {
          toolCallId: 'a', title: 'bash', rawInput: { command: 'echo **буквально**' }, status: 'pending',
        });
        update('tool_call_update', { toolCallId: 'a', status: 'in_progress' });
        // Разрешение приходит с задержкой: кадр строки активности
        // с фазой инструмента должен успеть нарисоваться.
        setTimeout(() => send({ id: 'permission', method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: 'a' }, options: [{ kind: 'allow_once', optionId: 'once' }],
        } }), 600);
      } else if (id === 'permission') {
        update('agent_message_chunk', { content: { text: '**Ответ**' }, messageId: 'ответ' });
        update('tool_call_update', {
          toolCallId: 'a', status: message.result.outcome.optionId === 'once' ? 'completed' : 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'скрытая строка' } }],
        });
        send({ id: prompt, result: { stopReason: 'end_turn' } });
      }
    }
  `;

  /**
   * Дочерний процесс отвечает локально по ACP. Ждём конкретный кадр,
   * чтобы клавиша не пришла до активации соответствующего поля.
   */
  async function waitFor(pattern: RegExp): Promise<void> {
    const deadline = performance.now() + 3000;

    while (!pattern.test(clean(output)) && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.match(clean(output), pattern);
  }

  const options = parseChatOptions(['-p', 'deepseek', '--mode', 'workspace-write']);
  const chat = runTerminalChat(options, ['--input-type=module', '--eval', worker, '--'], {
    binaryVersion: '1.0.0', packageId: '1'.repeat(64), platform: 'linux', arch: 'x64',
  });

  try {
    await waitFor(/Спроси что угодно/u);
    stdin.write('Тестовая задача\r');
    await waitFor(/Разрешить один раз/u);
    // Размышление модели попадает в ленту свёрнутым блоком, инструмент называет фазу строки активности.
    assert.match(clean(output), /│ · Размышление +▸ 2 строки/u);
    assert.match(clean(output), /[⠋⠙⠹⠸⠼⠴] Выполняет bash… +\dс/u);
    assert.doesNotMatch(clean(output), /Доступна версия/u);
    finishUpdate(Response.json({ name: '@grigdesk/dsh', version: '1.1.0' }));
    await waitFor(/Доступна версия 1\.1\.0/u);
    assert.match(clean(output), /\$ echo \*\*буквально\*\*/u);
    assert.match(clean(output), /⚠ Выполнить команду\?/u);
    assert.match(clean(output), /› 2\. Отклонить/u);
    stdin.write('\x1b[A');
    await waitFor(/› 1\. Разрешить один раз/u);
    stdin.write('\r');
    await waitFor(/Готово · \d+с/u);
    assert.match(clean(output), /test-model · high · .* · Тестовая задача/u);
    assert.match(clean(output), /✓ bash  echo \*\*буквально\*\* +▸ 1 строка/u);
    assert.match(clean(output), /›  Тестовая задача/u);
    assert.doesNotMatch(clean(output), /скрытая строка|проверяю|\*\*Ответ\*\*/u);

    // Ход завершён: такты строки активности остановлены, экран ждёт ввода.
    await settle();
    const finished = output.length;

    await new Promise((resolve) => setTimeout(resolve, TICK_MS * 2 + 120));
    assert.equal(output.length, finished, 'после хода строка активности не тикает');
    assert.doesNotMatch(clean(output.slice(finished)), /[⠋⠙⠹⠸⠼⠴]/u);
    stdin.write('\t');
    await settle();
    stdin.write('\r');
    await waitFor(/Целиком \[ключ скрыт\], части \[ключ скрыт\]/u);
    assert.doesNotMatch(clean(output), /тестовый-ключ/u);
    stdin.write('\r\t\t\x1b[6~');
    await settle();
    stdin.write('/resume сохранённая\r');
    await waitFor(/Сессия продолжена/u);
    await waitFor(/deepseek-flash · high/u);
    assert.match(clean(output), /›  Сохранённый запрос \*\*как есть\*\*/u);
    assert.doesNotMatch(clean(output), /Вы ›/u);
    stdin.write('/exit\r');
    assert.equal(await chat, 0);
  } finally {
    finishUpdate(new Response(null, { status: 503 }));
    stdin.write('\x03\x03');
    await chat;
    process.env = savedEnv;
    Object.defineProperty(process, 'stdin', savedIn);
    Object.defineProperty(process, 'stdout', savedOut);
    await rm(home, { recursive: true, force: true });
  }
});

test('runTerminalChat: Ctrl+C → «Отмена…», старый инструмент не мешает', { timeout: 8000 }, async (t) => {
  const { runTerminalChat } = await import('../src/launcher/terminalChat.ts');
  const { parseChatOptions } = await import('../src/launcher/chatProfile.ts');
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  const home = await mkdtemp(join(tmpdir(), 'dsh-tui-cancel-'));
  const savedIn = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const savedOut = Object.getOwnPropertyDescriptor(process, 'stdout')!;
  const savedEnv = process.env;
  let output = '';

  stdout.columns = 120;
  stdout.rows = 24;
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
  process.env = {
    ...savedEnv, DEEPSEEK_API_KEY: 'тестовый-ключ', GRIGDESK_DEEPSEEK_HOME: home, GRIGDESK_DSH_CACHE: home,
  };

  // Первый ход после отмены не закрывает свой инструмент вовсе — как мост без tool/result.
  // Второй ход закрывает инструмент с задержкой и держит ответ, чтобы фаза после него нарисовалась.
  const worker = `
    import { createInterface } from 'node:readline';
    const sessionId = 'тест';
    const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    const tool = (sessionUpdate, data) => send({
      method: 'session/update', params: { sessionId, update: { sessionUpdate, ...data } },
    });
    const configOptions = [{ id: 'model', currentValue: 'test-model' }];
    let turn = 0;
    let prompt;
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      const { method, id } = message;
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1 } });
      } else if (method === 'session/new') {
        send({ id, result: { sessionId, configOptions } });
      } else if (method === 'session/prompt' && ++turn === 1) {
        prompt = id;
        tool('tool_call', {
          toolCallId: 'a', title: 'bash', rawInput: { command: 'sleep 100' }, status: 'in_progress',
        });
      } else if (method === 'session/cancel') {
        setTimeout(() => send({ id: prompt, result: { stopReason: 'cancelled' } }), 300);
      } else if (method === 'session/prompt') {
        tool('tool_call', {
          toolCallId: 'c', title: 'read', rawInput: { path: 'README.md' }, status: 'in_progress',
        });
        setTimeout(() => {
          tool('tool_call_update', {
            toolCallId: 'c', status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
          });
          setTimeout(() => {
            tool('agent_message_chunk', { messageId: 'm2', content: { text: 'Второй ответ' } });
            send({ id, result: { stopReason: 'end_turn' } });
          }, 500);
        }, 300);
      }
    }
  `;

  async function waitFor(pattern: RegExp): Promise<void> {
    const deadline = performance.now() + 3000;

    while (!pattern.test(clean(output)) && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.match(clean(output), pattern);
  }

  const options = parseChatOptions(['-p', 'deepseek', '--mode', 'read-only']);
  const chat = runTerminalChat(options, ['--input-type=module', '--eval', worker, '--']);

  try {
    await waitFor(/Спроси что угодно/u);
    stdin.write('Первая задача\r');
    await waitFor(/[⠋⠙⠹⠸⠼⠴] Выполняет bash… +\dс/u);
    stdin.write('\x03');
    await waitFor(/Отмена…/u);
    await waitFor(/Ход отменён/u);
    assert.match(clean(output), /│ – bash  sleep 100/u, 'инструмент без результата отмечен отменённым');
    assert.doesNotMatch(clean(output), /Готово ·/u);

    // Новый ход: фаза называет только свой инструмент и возвращается к модели, а не к отменённому.
    const second = output.length;
    stdin.write('Вторая задача\r');
    await waitFor(/Выполняет read…/u);
    await waitFor(/Готово · \d+с/u);
    assert.doesNotMatch(clean(output.slice(second)), /Выполняет bash…/u,
      'фаза прежнего хода не возвращается');
    assert.match(clean(output.slice(second)), /│ ✓ read +/u);
    stdin.write('/exit\r');
    assert.equal(await chat, 0);
  } finally {
    stdin.write('\x03\x03');
    await chat;
    process.env = savedEnv;
    Object.defineProperty(process, 'stdin', savedIn);
    Object.defineProperty(process, 'stdout', savedOut);
    await rm(home, { recursive: true, force: true });
  }
});

/**
 * Контроллер видит настоящий поток символов. Смотрим только последний нарисованный
 * фрагмент, чтобы восстановление черновика не доказывалось старым кадром.
 */
function interactiveTurn() {
  const stdin = new FakeTty();
  const stdout = new FakeTty();
  const controller = new AbortController();
  const { signal } = controller;
  let output = '';

  stdout.rows = 26;
  stdout.on('data', (part) => {
    output += part;
  });
  const view = createTuiView({
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
    signal: new AbortController().signal, onInterrupt: () => controller.abort(),
  });
  view.status({ model: 'glm', directory: '~/app', access: 'Спрашивать' });
  view.startTurn();
  view.busy('Ответ модели…');
  const press = async (keys = '') => {
    output = '';
    if (keys) {
      stdin.write(keys);
    }
    await settle();
    return clean(output);
  };

  return { view, signal, press };
}

const menuCatalog: CommandCatalog = {
  glm: true,
  provider: [{ name: 'DeepSeek', value: 'deepseek', current: true }, { name: 'GLM', value: 'glm' }],
  model: [{ name: 'Flash', value: 'flash', current: true }, { name: 'Pro', value: 'pro' }],
  mode: [{ name: 'Только чтение', value: 'read-only' }],
  effort: [{ name: 'high', value: 'high', current: true }],
  skills: async () => ({
    skills: [
      { name: 'docs', description: 'Документация' },
      { name: 'check', description: 'Проверка' },
    ],
    incomplete: false,
  }),
};

test('выбор модели предлагает новые уровни, прямой ID и Esc сохраняют глубину', async (t) => {
  const { view, signal, press } = interactiveTurn();

  t.after(() => view.close());
  view.endTurn(true);
  view.commands(menuCatalog);
  const model = view.ask('', signal);
  assert.match(await press('/model\r'), /1\. Flash ✓[\s\S]+2\. Pro/u);
  await press('2');
  assert.equal(await model, '/model pro');
  view.commands({
    ...menuCatalog,
    model: [{ name: 'Pro', value: 'pro', current: true }],
    effort: [...menuCatalog.effort, { name: 'max', value: 'max' }],
  });
  const effort = view.ask('', signal);

  assert.match(await press(), /1\. high ✓[\s\S]+2\. max/u);
  await press('\x1b');
  await new Promise((resolve) => setTimeout(resolve, ESCAPE_TIMEOUT_MS + 30));
  await press('/model pro\r');
  assert.equal(await effort, '/model pro');
  const direct = view.ask('', signal);

  assert.doesNotMatch(await press(), /2\. max/u);
  await press('/model deepseek-v4-flash\r');
  assert.equal(await direct, '/model deepseek-v4-flash');
  const mode = view.ask('', signal);

  await press('/mode\r\r');
  assert.equal(await mode, '/mode read-only');
});

test('после выбора модели можно сразу открыть /provider вместо предложенного /effort', async (t) => {
  const { view, signal, press } = interactiveTurn();

  t.after(() => view.close());
  view.endTurn(true);
  view.commands(menuCatalog);
  const model = view.ask('', signal);
  await press('/model\r2');
  assert.equal(await model, '/model pro');
  view.commands({
    ...menuCatalog,
    model: [{ name: 'Pro', value: 'pro', current: true }],
    effort: [...menuCatalog.effort, { name: 'max', value: 'max' }],
  });
  const provider = view.ask('', signal);

  assert.match(await press(), /2\. max/u);
  assert.match(await press('/executor\r'), /1\. DeepSeek ✓[\s\S]+2\. GLM/u);
  await press('2');
  assert.equal(await provider, '/provider glm');
});

test('при просмотре старых сообщений /mode открывает права поверх истории', async (t) => {
  const { view, signal, press } = interactiveTurn();

  t.after(() => view.close());
  view.endTurn(true);
  view.commands(menuCatalog);
  view.print('Строка длинного ответа\n'.repeat(60));
  const input = view.ask('', signal);

  await press();
  assert.match(await press('\x1b[5~'), /к новым сообщениям/u);
  const filtered = await press('/mode');

  assert.match(filtered, /› \/mode +Выбрать права доступа/u);
  assert.match(filtered, /Enter открыть/u);
  assert.match(await press('\r'), /1\. Только чтение/u);
  await press('\r');
  assert.equal(await input, '/mode read-only');
});

test('Enter и Tab вставляют навыки в один черновик, команда не попадает в очередь', async (t) => {
  const { view, signal, press } = interactiveTurn();

  t.after(() => view.close());
  view.commands(menuCatalog);
  assert.match(await press('/skills\r'), /Команды доступны после завершения хода/u);
  await press('\x15');
  view.endTurn(true);
  const prompt = view.ask('', signal);

  assert.match(await press('/skills\r'), /\/docs +Документация/u);
  assert.match(await press('до\r'), /› \/docs /u);
  assert.match(await press('Первый шаг, затем $che'), /\/check +Проверка/u);
  assert.match(await press('\t'), /› \/docs Первый шаг, затем \/check /u);
  await press('перед выпуском\r');
  assert.equal(await prompt, '/docs Первый шаг, затем /check перед выпуском');
});

test('поиск /d поднимает /docs при получении каталога и учитывает ручной выбор', async (t) => {
  const { view, signal, press } = interactiveTurn();

  t.after(() => view.close());
  view.endTurn(true);
  view.commands(menuCatalog);
  const input = view.ask('', signal);

  assert.match(await press('/d'), /› \/docs +Документация/u);
  await press('\rДальше\r');
  assert.equal(await input, '/docs Дальше');
  const second = view.ask('', signal);

  await press('/d\x1b[B\x1b[B');
  await press('\r\r');
  assert.equal(await second, '/mode read-only');
});

test('запоздалый результат запроса навыков не возвращает закрытый список', async (t) => {
  const { view, signal, press } = interactiveTurn();
  let finish!: (value: SkillCatalog) => void;
  const pending = new Promise<SkillCatalog>((resolve) => {
    finish = resolve;
  });
  let calls = 0;

  t.after(() => view.close());
  view.endTurn(true);
  view.commands({ ...menuCatalog, skills: () => {
    calls++;
    return pending;
  } });
  const prompt = view.ask('', signal);

  assert.match(await press('Черновик $do'), /Ищу навыки/u);
  await press('\x1b');
  await new Promise((resolve) => setTimeout(resolve, ESCAPE_TIMEOUT_MS + 30));
  finish(await menuCatalog.skills());
  assert.doesNotMatch(await press(), /Документация/u);
  assert.equal(calls, 1);
  await press('\r');
  assert.equal(await prompt, 'Черновик $do');
});

test('очередь идёт по порядку, прерванный ход не отправляет её, черновик остаётся', async (t) => {
  const { view, signal, press } = interactiveTurn();

  t.after(() => view.close());
  const first = await press();
  assert.match(first, /Ответ модели…[\s\S]*Добавьте сообщение в очередь/u);
  assert.match(first, /Спрашивать[\s\S]*Enter в очередь/u);
  assert.match(await press('раз\rдва\rтри\r'), /В очереди 3  ›  три/u);
  assert.match(await press('\x1b[A'), /В очереди 2  ›  два[\s\S]*› три/u);
  view.endTurn(true);
  assert.equal(await view.ask(''), 'раз');
  view.startTurn();
  view.busy('Ответ модели…');
  await press();
  await press('\x1b');
  await new Promise((resolve) => setTimeout(resolve, ESCAPE_TIMEOUT_MS + 30));
  assert.equal(signal.aborted, true);
  view.endTurn(false);
  const next = view.ask('');

  assert.match(await press(), /На паузе 1/u);
  await press('\r');
  assert.equal(await next, 'три');
  const queued = view.ask('');

  await press('\x1b[A!\r');
  assert.equal(await queued, 'два!');
});

test('вопросы с выбором, собственный ответ и разрешение не отбирают черновик', async (t) => {
  const { view, signal, press } = interactiveTurn();

  t.after(() => view.close());
  await press('черновик\x1b[D');
  const questions = answerQuestions(view, [
    {
      id: 'a', question: 'Где?', multiSelect: true,
      options: [{ label: 'Дома' }, { label: 'В офисе' }],
    },
    { id: 'b', question: 'Когда?' },
  ], signal, clean);

  assert.match(await press(), /Вопрос ждёт ответа/u);
  await press('\x1b[1;2D \x1b[B \r');
  assert.match(await press('\x1bOS\r'), /Свой ответ…/u);
  const reply = await press('Завтра\r');

  assert.deepEqual((await questions).answers, [
    { id: 'a', selected: ['Дома', 'В офисе'] },
    { id: 'b', selected: [], custom: 'Завтра' },
  ]);
  assert.match(reply, /↪ Когда\?[\s\S]*Завтра/u);

  const spec = permissionPanel({ title: 'bash', rawInput: { command: 'pwd' } }, '/app', clean);
  const denied = view.interact(spec, signal);
  const first = await press();

  assert.match(first, /Выполнить команду\?[\s\S]*\$ pwd[\s\S]*› 2. Отклонить/u);
  assert.match(first, /Черновик  черновик/u);
  await press('\x1b[200~1\x1b[201~\r');
  assert.deepEqual(await denied, { selected: [1] });

  const granted = view.interact(spec, signal);

  await press('1\r');
  assert.match(await press('\x1b[A\r'), /› 1\. Разрешить один раз/u);
  await press('\r');
  assert.deepEqual(await granted, { selected: [0] });
  assert.match(await press('!'), /чернови!к/u);
});

test('один ответ может чередовать размышления и текст даже без идентификатора ACP', async (t) => {
  for (const id of ['одно сообщение', undefined]) {
    const { view, press } = interactiveTurn();

    t.after(() => view.close());
    for (const part of ['Блок', ' ', 'А', '\n', 'Строка 2']) {
      view.stream(part, id, 'thought');
    }
    view.stream('Первая ', id);
    view.stream('фраза.', id);
    view.stream('Блок Б', id, 'thought');
    view.stream('Вторая фраза.', id);
    const initial = await press();

    assert.match(initial, /Размышление +▸ 2 строки.*Первая фраза\./su);
    assert.match(initial, /Первая фраза\..*Размышление +▸ 1 строка.*Вторая фраза\./su);
    assert.doesNotMatch(initial, /Блок [АБ]|Строка 2/u);

    const first = await press('\t\r');
    assert.match(first, /Блок А.*Строка 2/su);
    assert.doesNotMatch(first, /Блок Б/u);
    assert.match(await press('\t\r'), /Блок Б/u);
  }
});

test('группа раскрывается отдельно от вывода, правка и ошибка остаются на виду', async (t) => {
  const { view, press } = interactiveTurn();

  t.after(() => view.close());
  for (const name of ['read', 'read', 'bash']) {
    view.tool({ name, command: 'детали', status: 'completed', output: 'результат' });
  }
  view.tool(toolDisplay({
    title: 'edit', status: 'completed',
    rawInput: { file_path: 'app.ts', old_string: 'до', new_string: 'раз\nдва' },
  }, clean));
  view.tool({ name: 'bash', command: 'ошибка', status: 'failed', output: 'сбой' });
  view.jobs(['task-one', 'task-two']);
  const collapsed = await press();

  assert.match(collapsed, /▸ 2 чтения · 1 команда/u);
  assert.match(collapsed, /app\.ts  \+2 −1/u);
  assert.match(collapsed, /✗ bash  ошибка/u);
  assert.match(collapsed, /В фоне 2  ·  task-two/u);
  assert.doesNotMatch(collapsed, /детали|результат/u);
  assert.match(await press('\t\r'), /✓ read  детали/u);
  assert.match(await press('\t\r'), /результат/u);
  assert.match(await press('\t\t\t\r'), /− до[\s\S]*\+ раз[\s\S]*\+ два/u);
});

test('разрешение на длинную правку и уточнение сохраняют размеры даже в узком окне', () => {
  const model = createScreen('Чат');
  model.running = true;
  model.busy = { since: 0, text: 'Работа', detail: 'пример' };
  model.queue = ['очередь'];
  model.status = { model: 'glm', directory: '/app', access: 'Спрашивать' };
  setInput(model, '日本\nтекст');
  const edit = permissionPanel({
    title: 'edit', rawInput: {
      file_path: 'app.ts', old_string: 'старое', new_string: 'новое\n'.repeat(90), replace_all: true,
      sandbox_permissions: 'danger-full-access', justification: 'причина',
    },
  }, '/app', clean);

  model.panel = createPanel(edit);
  const frame = assertFrame(model, 72, 18);
  const text = clean(frame.lines.join('\n'));

  assert.match(text, /Расширение прав.*все совпадения/u);
  assert.match(text, /причина/u);
  assert.match(text, /PgUp\/PgDn/u);
  assert.ok(frame.panel!.max > 0);
  assert.equal(frame.cursor, null);

  const question = createPanel({ kind: 'question', title: 'Где?', options: ['Тут'] });

  for (const panel of [model.panel, question, null]) {
    model.panel = panel;
    for (const width of [1, 8, 24, 34, 64, 101]) {
      for (const height of [1, 2, 4, 7, 9, 12, 24]) {
        assertFrame(model, width, height);
      }
    }
  }
});
