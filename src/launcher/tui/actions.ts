import type { Segment } from './palette.ts';
import type { TableLine } from './table.ts';
import { singleLine, wrapSegments } from './text.ts';

export interface Change {
  path: string;
  oldText?: string;
  newText: string;
  all: boolean;
}

export interface Tool {
  name: string;
  command: string;
  status: string;
  output: string;
  change?: Change;
}

export interface ToolBlock {
  tool: Tool;
  expanded: boolean;
}

const groups = new WeakMap<ToolBlock, ToolBlock>();
const plural = new Intl.PluralRules('ru');

/**
 * Числа для edit относятся к заменяемому фрагменту. Полная перезапись и замена
 * всех совпадений не сообщают размер старого файла и итоговую статистику.
 */
export function changeLabel(change: Change): Segment[] {
  const title: Segment = { text: singleLine(change.path), style: 'normal' };

  if (change.oldText === undefined || change.all) {
    const text = change.all ? ' · все совпадения' : ' · запись файла';

    return [title, { text, style: 'warning' }];
  }

  return [
    title,
    { text: '  +' + lineCount(change.newText), style: 'success' },
    { text: ' −' + lineCount(change.oldText), style: 'error' },
  ];
}

function lineCount(value: string): number {
  return value ? value.replace(/\n$/u, '').split('\n').length : 0;
}

/**
 * Для разрешения и раскрытого события используем одни и те же буквальные строки.
 * Перенос длинной строки не меняет счётчик добавлений и удалений.
 */
export function changeRows(change: Change, width: number): TableLine[] {
  const rows: TableLine[] = [];

  for (const [sign, content] of [['−', change.oldText], ['+', change.newText]] as const) {
    if (!content) {
      continue;
    }

    const plus = sign === '+';
    const style = plus ? 'success' : 'error';
    const gutter = width > 3 ? 2 : 0;

    for (const text of content.replace(/\n$/u, '').split('\n')) {
      const wrapped = wrapSegments([{ text, style }], width - gutter, 0, false);

      for (const [index, segments] of wrapped.entries()) {
        const marker = index === 0 ? sign + ' ' : '  ';

        rows.push({
          segments: gutter ? [{ text: marker, style }, ...segments] : segments,
          surface: plus ? 'added' : 'removed',
        });
      }
    }
  }

  if (!rows.length) {
    rows.push({ segments: [{ text: 'Пустой файл', style: 'warning' }] });
  }

  return rows;
}

/**
 * Группируем только успешные вызовы. Ошибки, незавершённые команды, размышления
 * и изменения файлов остаются видимыми, даже когда остальная группа свёрнута.
 */
export function groupable(entry: ToolBlock | { text: string }): entry is ToolBlock {
  return 'tool' in entry && entry.tool.status === 'completed' && !entry.tool.change;
}

/**
 * Заголовок привязан к первому действию, поэтому при появлении очередного результата
 * он сохраняет фокус и состояние раскрытия. Сами вызовы остаются отдельными блоками.
 */
export function actionGroup(items: ToolBlock[]): ToolBlock {
  const first = items[0]!;
  let group = groups.get(first);

  if (!group) {
    group = { tool: { name: '', command: '', output: '', status: 'completed' }, expanded: false };
    groups.set(first, group);
  }

  const counts = [0, 0, 0, 0];
  const forms = [
    ['чтение', 'чтения', 'чтений'], ['поиск', 'поиска', 'поисков'],
    ['команда', 'команды', 'команд'], ['действие', 'действия', 'действий'],
  ];

  for (const { tool: { name } } of items) {
    const type = ['read', 'read_image'].includes(name) ? 0
      : ['grep', 'glob', 'web_search'].includes(name) ? 1 : name === 'bash' ? 2 : 3;

    counts[type]! += 1;
  }

  group.tool.name = counts.flatMap((count, i) => {
    const form = plural.select(count);
    const unit = forms[i]![form === 'one' ? 0 : form === 'few' ? 1 : 2];

    return count ? [`${count} ${unit}`] : [];
  }).join(' · ');

  return group;
}
