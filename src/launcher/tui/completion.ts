/**
 * Только явные команды клиента управляют чатом. Навыки разрешает Harness
 * в контексте сессии, их выбор всегда оставляет редактируемый черновик.
 */
import type { Key } from './keys.ts';
import type { Segment } from './palette.ts';
import { cells, elide, graphemes, pad, singleLine } from './text.ts';

export interface MenuOption {
  name: string;
  value: string;
  detail?: string;
  current?: boolean;
}

export interface SkillCatalog {
  skills: { name: string; description: string }[];
  incomplete: boolean;
}

export interface CommandCatalog {
  glm: boolean;
  vision?: boolean;
  provider: MenuOption[];
  model: MenuOption[];
  effort: MenuOption[];
  mode: MenuOption[];
  skills(): Promise<SkillCatalog>;
}

type Scope = 'commands' | 'provider' | 'model' | 'effort' | 'mode' | 'skills';
type Action = 'run' | 'open' | 'insert' | 'pick';

interface Item {
  label: string;
  detail: string;
  action: Action;
  value: string;
  current?: boolean;
}

export interface Menu {
  scope: Scope;
  prefix: string;
  suffix: string;
  items: Item[];
  selected: number;
  navigated?: boolean;
  message: string;
  partial: boolean;
  numbered: boolean;
}

export interface MenuArea {
  menu: Menu;
  row: number;
  left: number;
  right: number;
  first: number;
  count: number;
}

type SkillResult = SkillCatalog | 'loading' | 'error';

const commands = [
  ['model', 'Выбрать модель и уровень рассуждения'],
  ['provider', 'Сменить исполнителя · новый чат'],
  ['skills', 'Найти навык и вставить в запрос'],
  ['effort', 'Настроить уровень рассуждения'],
  ['image', 'Отправить файл · /image путь [:: вопрос]'],
  ['mode', 'Выбрать права доступа · новая сессия'],
  ['status', 'Модель, папка, права и сессия'],
  ['resume', 'Продолжить сохранённую сессию'],
  ['clear', 'Начать новый чат, сохранив предыдущий'],
  ['plan', 'Включить планирование · /plan off выключить'],
  ['goal', 'Показать или задать цель'],
  ['update', 'Посмотреть версию DSH и обновления'],
  ['help', 'Показать справку и клавиши'],
  ['exit', 'Выйти из DSH'],
] as const;
const aliases = new Map([
  ['permissions', 'mode'], ['skill', 'skills'], ['executor', 'provider'], ['models', 'model'],
]);

/**
 * Набор подменю един для разбора префикса и выбора из списка.
 * Все остальные команды выполняются в терминальном чате напрямую.
 */
function opensMenu(id: string): id is Exclude<Scope, 'commands'> {
  return id === 'provider' || id === 'model' || id === 'mode' || id === 'effort' || id === 'skills';
}

export function isChatCommand(name: string): boolean {
  return commands.some(([id]) => id === name) || aliases.has(name) || name === 'stop';
}

/**
 * Команда начинается только с первого символа поля. Внутри запроса
 * завершаем лишь отдельное $имя, оставляя пути и переменные $HOME в покое.
 */
export function menuToken(input: string, caret: number) {
  const match = /^\/([\p{L}0-9-]*)(?: +(.*))?$/u.exec(input);

  if (match && caret === graphemes(input).length) {
    const name = match[1]!.toLowerCase();
    const id = aliases.get(name) ?? name;
    const argument = match[2];

    if (argument === undefined) {
      return { scope: 'commands' as const, query: name, prefix: '', suffix: '' };
    }

    if (opensMenu(id)) {
      return { scope: id, query: argument.trim(), prefix: '', suffix: '' };
    }
  }

  if (!input.includes('$')) {
    return null;
  }

  const glyphs = graphemes(input);
  const left = glyphs.slice(0, caret).join('');
  const token = /(?:^|\s)\$([\p{Ll}0-9-]*)$/u.exec(left);
  const suffix = glyphs.slice(caret).join('');

  if (!token || suffix && !/^\s/u.test(suffix)) {
    return null;
  }

  const query = token[1]!;

  // Позиционные параметры оболочки и суммы не должны блокировать отправку.
  // Имена с числом в начале, например $3d, доступны после ввода буквы.
  if (/^\d+$/u.test(query)) {
    return null;
  }

  return { scope: 'skills' as const, query, prefix: left.slice(0, -query.length - 1), suffix };
}

/**
 * Точное совпадение важнее префикса, затем ищем в имени и описании.
 * В частности, /mode не должен выбирать /model первым.
 */
function rank(item: Item, query: string): number {
  const name = item.label.replace(/^\//u, '').toLowerCase();
  const id = item.value.toLowerCase();

  if (!query || name === query || id === query || aliases.get(query) === id && item.action === 'open') {
    return 0;
  }
  if (name.startsWith(query) || id.startsWith(query)) {
    return 1;
  }
  if (name.includes(query) || id.includes(query)) {
    return 2;
  }

  return item.detail.toLowerCase().includes(query) ? 3 : 4;
}

/**
 * Каталог команд отражает текущее подключение, в том числе отсутствие
 * изменяемого уровня рассуждения и неподдерживаемые команды других сервисов.
 */
export function buildMenu(
  token: NonNullable<ReturnType<typeof menuToken>>, catalog: CommandCatalog,
  skills: SkillResult, update: boolean,
): Menu {
  const { scope, prefix, suffix } = token;
  const query = token.query.toLowerCase();
  const entries: Item[] = [];
  let message = 'Совпадений нет';

  if (scope === 'commands') {
    const current = catalog.provider.find((provider) => provider.current)?.name;
    const model = 'Выбрать модель' + (catalog.effort.length > 1 ? ' и уровень рассуждения' : '');

    for (const [id, detail] of commands) {
      if (!catalog.glm && (id === 'goal' || id === 'plan')
        || id === 'image' && !catalog.vision || id === 'effort' && !catalog.effort.length) {
        continue;
      }

      const description = id === 'update' && update ? 'Доступно обновление · посмотреть выпуск'
        : id === 'model' ? model + (current ? ' · ' + current : '') : detail;

      entries.push({
        label: '/' + id, detail: description, action: opensMenu(id) ? 'open' : 'run', value: id,
      });
    }
  }

  if (scope === 'skills' || scope === 'commands' && query) {
    if (skills === 'loading') {
      message = 'Ищу навыки…';
    } else if (skills === 'error') {
      message = 'Не удалось получить навыки · Esc и /skills для повтора';
    } else {
      for (const { name, description } of skills.skills) {
        if (scope === 'skills' || !isChatCommand(name)) {
          entries.push({ label: '/' + name, detail: description, action: 'insert', value: name });
        }
      }

      if (skills.incomplete) {
        message = 'Часть навыков недоступна';
      } else if (!skills.skills.length && scope === 'skills') {
        message = 'Нет навыков · добавьте .agents/skills/имя/SKILL.md';
      }
    }
  } else if (scope !== 'commands') {
    for (const { name, value, detail, current } of catalog[scope]) {
      entries.push({ label: name, detail: detail ?? '', action: 'pick', value, current });
    }

    if (!entries.length) {
      message = 'В этой сессии нет вариантов выбора';
    }
  }

  const items = entries.map((item) => ({ item, rank: rank(item, query) }))
    .filter((entry) => entry.rank < 4)
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
  const selected = query ? 0 : Math.max(0, items.findIndex((item) => item.current));
  const partial = scope === 'skills' && typeof skills !== 'string' && skills.incomplete;
  const numbered = !query && scope !== 'commands' && scope !== 'skills';

  return { scope, prefix, suffix, items, selected, message, partial, numbered };
}

/**
 * Вставка не отправляет сообщение. Конфликтующий с командой навык
 * получает текст перед /имя, чтобы клиент не исполнил одноимённую команду.
 */
export function applyItem(menu: Menu, tab: boolean) {
  const item = menu.items[menu.selected];

  if (!item) {
    return;
  }

  if (item.action === 'insert') {
    const before = !menu.prefix.trim() && isChatCommand(item.value) ? 'Используй навык ' : '';
    const left = menu.prefix + before + item.label;
    const input = left + (menu.suffix || ' ');

    return { input, caret: graphemes(left).length + 1, run: false };
  }

  const open = item.action === 'open' || item.action === 'run' && item.value === 'image';
  const value = item.action === 'pick' ? menu.scope + ' ' + item.value : item.value;
  const input = '/' + value + (open || tab && item.action === 'run' ? ' ' : '');

  return { input, caret: graphemes(input).length, run: !open && !tab };
}

/**
 * Колесо и клик используют последний показанный набор строк. Устаревший
 * клик не выбирает другой пункт после фильтрации или прихода каталога.
 */
export function navigate(menu: Menu, key: Key, area?: MenuArea): 'apply' | 'handled' | undefined {
  const size = menu.items.length;
  const page = area?.count || 1;

  if (key.kind === 'text' && menu.numbered && /^[1-9]$/u.test(key.value) && Number(key.value) <= size) {
    menu.selected = Number(key.value) - 1;
    return 'apply';
  }
  if (key.kind === 'pointer') {
    if (area?.menu !== menu || key.row < area.row || key.row >= area.row + area.count
      || key.column < area.left || key.column > area.right) {
      return;
    }
    if (key.action === 'press') {
      menu.selected = area.first + key.row - area.row;
      return 'apply';
    }
    menu.selected = Math.max(0, Math.min(size - 1, menu.selected + (key.action === 'up' ? -1 : 1)));
  } else if (key.kind === 'up' || key.kind === 'down') {
    menu.selected = (menu.selected + (key.kind === 'down' ? 1 : -1) + size) % Math.max(size, 1);
  } else if (key.kind === 'pageUp' || key.kind === 'pageDown') {
    const next = menu.selected + (key.kind === 'pageDown' ? page : -page);

    menu.selected = Math.max(0, Math.min(size - 1, next));
  } else if (key.kind === 'enter' || key.kind === 'tab') {
    return 'apply';
  } else {
    return;
  }

  menu.navigated = size > 0;
  return 'handled';
}

/**
 * Команды и описания выравниваются по экранным клеткам, включая двойную ширину.
 * Высота окна ограничивает список, выбранная строка всегда остаётся на экране.
 */
export function menuRows(menu: Menu, width: number, limit: number) {
  const count = Math.min(8, menu.items.length, Math.max(0, limit));
  const first = Math.max(0, Math.min(menu.items.length - count, menu.selected - Math.floor(count / 2)));
  const visible = menu.items.slice(first, first + count);
  const split = Math.max(12, Math.floor(width * 0.43));
  const longest = menu.items.reduce((max, entry) => Math.max(max, cells(entry.label)), 10);
  const numbers = menu.numbered && width >= 18;
  const column = Math.min(split, longest + (numbers ? 5 : 2));
  const rows = visible.map(({ label, detail, current }, index) => {
    const active = index + first === menu.selected;
    const lead = active ? '› ' : '  ';
    const suffix = current ? ' ✓' : '';
    const n = first + index + 1;
    const text = (numbers ? n <= 9 ? n + '. ' : '   ' : '') + singleLine(label);
    const length = width < 27 ? Math.max(0, width - 2) : column;
    const title = elide(text, length - cells(suffix)) + suffix;
    const parts: Segment[] = [
      { text: lead + pad(title, length), style: active ? 'choice' : current ? 'user' : 'bold' },
    ];

    if (width >= 27) {
      const description = elide(singleLine(detail), width - length - 4);

      parts.push({ text: '  ' + description, style: active ? 'choiceDetail' : 'dim' });
    }

    return { active, parts };
  });

  return { first, count, rows };
}
