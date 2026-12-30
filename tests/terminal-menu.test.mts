import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyItem, buildMenu, menuRows, menuToken, navigate, type CommandCatalog,
} from '../src/launcher/tui/completion.ts';
import { append, createScreen, render, setInput } from '../src/launcher/tui/screen.ts';
import { cells, clean, graphemes } from '../src/launcher/tui/text.ts';
import { updateCommand } from '../src/launcher/updateCheck.ts';

const skills = {
  incomplete: false,
  skills: [
    { name: 'docs', description: 'Обновить документацию' },
    { name: 'review', description: 'Проверить изменения' },
    { name: 'exit', description: 'Конфликт имён' },
  ],
};
const catalog: CommandCatalog = {
  glm: false,
  provider: [{ name: 'DeepSeek', value: 'deepseek', current: true }, { name: 'GLM', value: 'glm' }],
  model: [
    { name: 'Flash', value: 'deepseek-flash' },
    { name: 'Pro', value: 'deepseek-v4-pro', current: true },
  ],
  mode: [{ name: 'Авто', value: 'workspace-write' }],
  effort: [{ name: 'Высокий', value: 'high' }],
  skills: async () => skills,
};

/**
 * В обычном сценарии курсор стоит в конце. Для вставки в середине
 * вычисляем позицию в тех же графемах, что использует редактор.
 */
function menu(input: string, before = input, config = catalog) {
  const token = menuToken(input, graphemes(before).length);
  assert.ok(token);
  return buildMenu(token, config, skills, false);
}

test('точный /mode важнее /model, команда и навык с общим именем различаются', () => {
  const commands = menu('/').items.map(({ label }) => label);

  assert.deepEqual(commands.slice(0, 5), ['/model', '/provider', '/skills', '/effort', '/mode']);
  assert.ok(!commands.includes('/plan') && !commands.includes('/goal'));
  assert.ok(!commands.includes('/docs'));
  const glm = menu('/', '/', { ...catalog, glm: true, effort: [] }).items;
  assert.ok(glm.some(({ value }) => value === 'plan'));
  assert.ok(glm.some(({ value }) => value === 'goal'));
  assert.ok(!glm.some(({ value }) => value === 'effort'));
  assert.equal(applyItem(menu('/mode'), false)?.input, '/mode ');
  assert.equal(applyItem(menu('/model'), true)?.input, '/model ');
  assert.equal(applyItem(menu('/permissions'), false)?.input, '/mode ');
  assert.equal(applyItem(menu('/skill'), false)?.input, '/skills ');
  assert.equal(applyItem(menu('/exit'), false)?.run, true);
  assert.equal(applyItem(menu('/exit'), true)?.run, false);
  assert.equal(applyItem(menu('$exit'), false)?.input, 'Используй навык /exit ');
  assert.equal(applyItem(menu('/skills док'), false)?.input, '/docs ');
  assert.equal(applyItem(menu('/rev'), true)?.input, '/review ');
});

test('выбор исполнителя доступен через /provider и /executor и отделён от модели', () => {
  const root = menu('/');
  assert.match(root.items[0]!.detail, /DeepSeek/u);
  assert.equal(applyItem(menu('/executor'), false)?.input, '/provider ');
  assert.equal(applyItem(menu('/models'), false)?.input, '/model ');
  const providers = menu('/provider ');

  assert.equal(providers.selected, 0);
  assert.equal(navigate(providers, { kind: 'down' }), 'handled');
  assert.equal(applyItem(providers, false)?.input, '/provider glm');
  assert.equal(applyItem(menu('/executor glm'), false)?.input, '/provider glm');
});

test('выбор навыка заменяет только $имя у курсора, оставляет текст и второй навык', () => {
  const ordinary = [
    '/var/log', 'https://d.sh', 'echo $HOME', 'echo $1', 'Цена $100', 'a$docs', 'путь /docs', '/docs ',
  ];

  for (const text of ordinary) {
    assert.equal(menuToken(text, graphemes(text).length), null);
  }
  assert.equal(menuToken('$3d', 3)?.query, '3d');
  const left = 'Ж👩‍💻 /review затем ';
  const right = ' до релиза';
  const draft = left + '$do' + right;
  const token = menu(draft, left + '$do');

  assert.deepEqual(applyItem(token, true), {
    input: left + '/docs' + right, caret: graphemes(left + '/docs ').length, run: false,
  });
  assert.equal(menuToken(draft, graphemes(left + '$d').length), null);
  assert.equal(applyItem(menu('/docs далее $rev'), false)?.input, '/docs далее /review ');
});

test('модель выбирается по ID, подписи, цифре и клику, вставка цифры не нажимает кнопку', () => {
  const models = menu('/model ');

  assert.equal(models.selected, 1);
  assert.equal(applyItem(models, false)?.input, '/model deepseek-v4-pro');
  assert.match(menuRows(models, 80, 2).rows[1]!.parts[0]!.text, /› 2\. Pro ✓/u);
  assert.equal(navigate(models, { kind: 'paste', value: '1' }), undefined);
  assert.equal(navigate(models, { kind: 'text', value: '1' }), 'apply');
  assert.equal(applyItem(models, false)?.input, '/model deepseek-flash');
  const filtered = menu('/model v4-p');

  assert.equal(filtered.items.length, 1);
  assert.equal(navigate(filtered, { kind: 'text', value: '1' }), undefined);
  assert.equal(applyItem(filtered, false)?.input, '/model deepseek-v4-pro');
  const area = { menu: models, row: 3, left: 3, right: 40, first: 0, count: 2 };
  const pointer = { kind: 'pointer', action: 'press', row: 4, column: 8 } as const;

  assert.equal(navigate(filtered, pointer, area), undefined);
  assert.equal(navigate(models, { ...pointer, row: 5 }, area), undefined);
  assert.equal(navigate(models, pointer, area), 'apply');
  assert.equal(models.selected, 1);
  assert.equal(navigate(models, { ...pointer, action: 'up' }, area), 'handled');
  assert.equal(models.selected, 0);
});

test('в списке видны загрузка, ошибка, отсутствие навыков и неполный каталог', () => {
  const token = menuToken('/skills ', 8)!;
  const empty = buildMenu(token, catalog, { skills: [], incomplete: false }, false);

  assert.match(buildMenu(token, catalog, 'loading', false).message, /Ищу/u);
  assert.match(buildMenu(token, catalog, 'error', false).message, /Не удалось/u);
  assert.match(empty.message, /SKILL\.md/u);
  assert.equal(applyItem(empty, false), undefined);
  const part = buildMenu(token, catalog, { ...skills, incomplete: true }, false);
  assert.equal(part.partial, true);
  assert.equal(part.items.length, 3);
  assert.equal(menu('/skills несуществующий').items.length, 0);
});

test('уведомление и список делят экран, при прокрутке сохраняются выбор и координаты', () => {
  const screen = createScreen('Чат');
  const href = 'https://github.com/EvilDevRu/grigdesk-dsh/releases/tag/v1.3.0';

  screen.version = '1.2.0';
  screen.color = true;
  screen.update = { version: '1.3.0', href };
  screen.status = { model: 'Flash', directory: '/test', access: 'Авто' };
  const list = menu('/');
  screen.menu = list;
  setInput(screen, '/');
  const first = render(screen, 100, 26);
  const text = clean(first.lines.join('\n'));

  assert.ok(first.menu);
  assert.equal(first.menu.count, 8);
  assert.match(text, /╭─+╮[\s\S]+1\.2\.0 → 1\.3\.0[\s\S]+╰─+╯/u);
  assert.ok(text.includes(updateCommand));
  assert.ok(first.lines.join('').includes('\x1b]8;;' + href));
  assert.ok(clean(first.lines[first.menu.row - 1]!).includes('› /model'));
  navigate(list, { kind: 'pageDown' }, first.menu);
  assert.equal(list.selected, first.menu.count);
  const last = render(screen, 100, 26);
  assert.ok(last.menu && last.menu.first > 0);
  assert.ok(last.menu.first + last.menu.count > list.selected);
  navigate(list, { kind: 'pageUp' }, last.menu);
  assert.equal(list.selected, 0);

  for (const width of [9, 20, 32, 42, 57, 78, 100]) {
    for (const height of [3, 5, 9, 14, 15, 20, 21, 24]) {
      screen.color = false;
      const frame = render(screen, width, height);

      assert.equal(frame.lines.length, height);
      assert.ok(frame.cursor && frame.cursor.row <= height);
      for (const row of frame.lines) {
        assert.equal(cells(row), width, JSON.stringify(row));
        assert.ok(!row.includes('\x1b'));
      }
    }
  }

  append(screen, 'Сообщение пользователя', 'user');
  const compact = render(screen, 100, 26).lines.join('\n');

  assert.ok(!compact.includes(updateCommand));
  assert.ok(compact.includes('1.3.0'));
  assert.ok(compact.includes('Сообщение пользователя'));
});
