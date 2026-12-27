import { changeRows, type Change } from './actions.ts';
import type { Style } from './palette.ts';
import type { TableLine } from './table.ts';
import { clean, singleLine, wrapSegments } from './text.ts';

export interface Interaction {
  kind: 'permission' | 'question';
  title: string;
  detail?: string;
  change?: Change;
  options: string[];
  multiple?: boolean;
}

export interface Decision {
  selected: number[];
  custom?: string;
}

export interface Panel extends Interaction {
  focus: 'draft' | 'options' | 'custom';
  selected: number;
  checked: Set<number>;
  scroll: number | null;
}

export interface PanelArea {
  row: number;
  indices: (number | undefined)[];
  top: number;
  max: number;
  page: number;
}

interface PanelLine extends TableLine {
  option?: number;
}

/**
 * Уточнение сначала оставляет клавиатуру у черновика. Для действий разрешающей
 * кнопкой служит только явный выбор, начальное значение всегда «Отклонить».
 */
export function createPanel(spec: Interaction): Panel {
  const confirm = spec.kind === 'permission';

  return {
    ...spec,
    options: confirm ? ['Разрешить один раз', 'Отклонить'] : [...spec.options, 'Свой ответ'],
    focus: confirm ? 'options' : 'draft',
    selected: confirm ? 1 : 0,
    checked: new Set(),
    scroll: null,
  };
}

/**
 * Подробности и варианты переносятся по фактической ширине. Все строки
 * многострочного варианта ссылаются на один ответ в исходном массиве.
 */
function panelContent(panel: Panel, width: number): PanelLine[] {
  const confirm = panel.kind === 'permission';
  const lines: PanelLine[] = [];
  const add = (value: string, style: Style, option?: number) => {
    for (const text of clean(value).split('\n')) {
      const wrapped = wrapSegments([{ text, style }], width, option === undefined ? 0 : 5, !confirm);

      for (const segments of wrapped) {
        lines.push({ segments, option });
      }
    }
  };

  add((confirm ? '⚠ ' : '? ') + singleLine(panel.title), confirm ? 'warning' : 'heading');

  if (panel.detail) {
    add(panel.detail, 'normal');
  }

  if (panel.change) {
    lines.push(...changeRows(panel.change, width));
  }

  if (panel.focus === 'custom') {
    return lines;
  }

  for (const [index, option] of panel.options.entries()) {
    const active = panel.focus === 'options' && panel.selected === index;
    const mark = panel.multiple && index < panel.options.length - 1
      ? panel.checked.has(index) ? '[x] ' : '[ ] ' : '';
    const prefix = `${active ? '›' : ' '} ${index + 1}. ${mark}`;

    add(prefix + singleLine(option), active ? 'selected' : 'normal', index);
  }

  return lines;
}

/**
 * Длинные разрешения листаются целиком, без усечения команды или содержимого файла.
 * Обе кнопки остаются рядом с областью просмотра, пока высота позволяет их показать.
 */
export function panelRows(panel: Panel, width: number, limit: number): {
  lines: PanelLine[];
  area: PanelArea;
} {
  const all = panelContent(panel, width);
  const pin = panel.kind === 'permission' && width >= 24 && limit >= 4 ? 2 : 0;
  const fixed = pin ? all.splice(-pin) : [];
  const page = Math.max(0, limit - pin);
  const max = Math.max(0, all.length - page);
  const target = all.findIndex((line) => line.option === panel.selected);
  const follow = panel.focus === 'options' && target >= page ? target - page + 1 : 0;
  const top = Math.min(max, Math.max(0, panel.scroll ?? follow));
  const lines = [...all.slice(top, top + page), ...fixed];

  return { lines, area: { row: 0, indices: lines.map((line) => line.option), top, max, page } };
}

/**
 * Подсказка сообщает, кому сейчас принадлежит Enter. Когда видна только часть
 * запроса, указываем положение в нём и клавиши прокрутки.
 */
export function panelHint(panel: Panel, area: PanelArea, width: number): string {
  const scroll = area.max ? `PgUp/PgDn ${area.top + 1}/${area.max + 1}  ` : '';
  let text = '↑↓ выбрать  Enter ответить  Esc к черновику';

  if (panel.kind === 'permission') {
    text = width < 52 ? '↑↓ выбор  Enter ОК  Esc отказ' : '↑↓ выбрать  Enter подтвердить  Esc отклонить';
  } else if (panel.focus === 'draft') {
    text = width < 50 ? 'Shift+← ответить' : 'Shift+← ответить  Enter в очередь  Esc стоп';
  } else if (panel.focus === 'custom') {
    text = 'Enter ответить  Esc назад';
  } else if (panel.multiple) {
    text = 'Пробел отметить  Enter ответить  Esc к черновику';
  }

  return scroll + text;
}
