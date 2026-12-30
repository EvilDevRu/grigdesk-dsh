/**
 * Раскладка терминального чата возвращает кадр и координаты интерактивных областей.
 * Контроллер использует те же координаты для кликов, которые терминал уже показал.
 */
import type { UpdateNotice } from '../updateCheck.ts';
import { actionGroup, changeLabel, changeRows, groupable, type Tool, type ToolBlock } from './actions.ts';
import { codeLine } from './code.ts';
import { menuRows, type Menu, type MenuArea } from './completion.ts';
import { panelHint, panelRows as dialogRows, type Panel, type PanelArea } from './interaction.ts';
import { markdownBlocks } from './markdown.ts';
import { paint, type Background, type Segment, type Style } from './palette.ts';
import { tableRows, type TableLine } from './table.ts';
import { cells, clean, elide, glyphWidth, graphemes, pad, singleLine, wrapSegments } from './text.ts';
import { updateCard } from './updateCard.ts';

interface Entry {
  text: string;
  style: Style;
  literal: boolean;
}

export type { Tool, ToolBlock };

export interface SelectModal {
  title: string;
  items: string[];
  selected: number;
  offset: number;
}

export interface ChatStatus {
  provider?: string;
  model: string;
  effort?: string;
  directory: string;
  access?: string;
}

export interface ScreenModel {
  title: string;
  version?: string;
  update: UpdateNotice | null;
  entries: (Entry | ToolBlock)[];
  /** Первая видимая строка истории. null держит экран у конца. */
  scroll: number | null;
  input: string;
  caret: number;
  prompt: string;
  editing: boolean;
  hint: string;
  warning: string;
  status: ChatStatus | null;
  task: string;
  toolFocus: ToolBlock | null;
  modal: SelectModal | null;
  menu: Menu | null;
  panel: Panel | null;
  running: boolean;
  queue: string[];
  jobs: string[];
  paused: boolean;
  /** Строка активности на время хода: текст фазы и момент начала, по которому идёт счётчик. */
  busy: { text: string; since: number; detail?: string } | null;
  color: boolean;
}

interface InputLine {
  text: string;
  start: number;
  columns: number[];
}

interface ToolArea {
  block: ToolBlock;
  row: number;
  left: number;
  right: number;
  index: number;
}

export interface Frame {
  lines: string[];
  cursor: { row: number; column: number } | null;
  history: { top: number; max: number; page: number };
  select?: { row: number; left: number; right: number; first: number; count: number };
  menu?: MenuArea;
  tools?: ToolArea[];
  input?: { row: number; lines: InputLine[] };
  panel?: PanelArea;
  queueRow?: number;
}

interface HistoryLine extends TableLine {
  block?: ToolBlock;
  width?: number;
  offset?: number;
}

const actionHint = '↑↓ Выбор   Enter / клик Применить   Esc Назад';
/** Такт строки активности: spinner сменяет кадр, счётчик секунд обновляется каждый четвёртый такт. */
export const TICK_MS = 250;
const spinner = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴'];
const paddedMinWidth = 32;
const proseWidth = 104;
const panelWidth = 112;
const toolStates: Record<string, Segment> = {
  pending: { text: '·', style: 'dim' },
  in_progress: { text: '◌', style: 'accent' },
  completed: { text: '✓', style: 'success' },
  failed: { text: '✗', style: 'error' },
  cancelled: { text: '–', style: 'warning' },
};
const outputPlural = new Intl.PluralRules('ru');
const messageCache = new WeakMap<Entry, { width: number; text: string; rows: HistoryLine[] }>();
const toolCache = new WeakMap<ToolBlock, {
  width: number; tool: Tool; expanded: boolean; rows: HistoryLine[];
}>();

export function createScreen(title = ''): ScreenModel {
  return {
    title, update: null, entries: [], scroll: null, input: '', caret: 0, prompt: '› ',
    editing: true, hint: '', warning: '', status: null, task: '', toolFocus: null,
    modal: null, menu: null, busy: null, panel: null, running: false, queue: [], jobs: [], paused: false,
    color: process.env.NO_COLOR === undefined,
  };
}

/**
 * Длительность считается по монотонным часам и показывает только целые секунды.
 * Минуты появляются, когда ход длится достаточно долго.
 */
export function elapsedLabel(elapsed: number): string {
  const seconds = Math.max(0, Math.floor(elapsed / 1000));
  const minutes = Math.floor(seconds / 60);

  return `${minutes ? `${minutes}м ` : ''}${seconds % 60}с`;
}

/**
 * Сохраняет сообщение целиком, чтобы разметка и интервалы не зависели
 * от того, какими фрагментами текст пришёл из ACP.
 */
export function append(model: ScreenModel, text: string, style: Style = 'normal', literal = false): void {
  const cleaned = clean(text);

  if (cleaned) {
    model.entries.push({ text: cleaned, style, literal });
  }
}

/**
 * Дописывает фрагмент только к последнему сообщению.
 * Обновления инструментов редактируют свои блоки отдельно.
 */
export function amend(model: ScreenModel, text: string, redact = clean): void {
  const last = model.entries.at(-1);

  if (last && 'text' in last) {
    last.text = redact(last.text + text);
  } else {
    append(model, redact(text));
  }
}

export function setInput(model: ScreenModel, value: string, caret?: number): void {
  model.input = clean(value);
  model.caret = caret ?? graphemes(model.input).length;
}

/**
 * Поле переносится по графемам. Колонки границ включают приглашение и отступы,
 * поэтому клик и вертикальное движение работают при любом размере окна.
 */
export function inputLines(model: ScreenModel, width: number, padded = width >= paddedMinWidth): InputLine[] {
  const inset = (width >= 28 ? 2 : 0) + (padded ? 2 : 0);
  const limit = width - inset;
  const prefix = width >= 6 ? model.prompt : '';
  const lines: InputLine[] = [];
  let line: InputLine = { text: prefix, start: 0, columns: [inset + cells(prefix) + 1] };

  for (const [index, glyph] of graphemes(model.input).entries()) {
    const size = glyphWidth(glyph);
    const visibleSize = Math.min(size, limit - inset);
    const newline = glyph === '\n';

    if (newline || line.columns.at(-1)! + visibleSize > limit + 1) {
      lines.push(line);
      line = { text: '', start: index + Number(newline), columns: [inset + 1] };
    }

    if (!newline) {
      line.text += size === visibleSize ? glyph : '�';
      line.columns.push(line.columns.at(-1)! + visibleSize);
    }
  }

  lines.push(line);

  if (line.columns.at(-1)! > limit) {
    lines.push({ text: '', start: line.start + line.columns.length - 1, columns: [inset + 1] });
  }

  return lines;
}

/**
 * Граница автоматического переноса относится к следующей строке.
 * На явном переводе строки остаётся отдельная позиция перед ним.
 */
export function caretRow(lines: readonly InputLine[], caret: number): number {
  return Math.max(0, lines.findLastIndex(({ start }) => start <= caret));
}

/**
 * Возвращает ближайшую позицию вставки к колонке указателя или вертикального перемещения.
 */
export function caretAt(line: InputLine, column: number): number {
  const next = line.columns.findIndex((current, index) => {
    const following = line.columns[index + 1];

    return following === undefined || column < (current + following) / 2;
  });

  return line.start + next;
}

function segment(text: string, style: Style = 'normal'): Segment {
  return { text, style };
}

/**
 * Обрезка и выравнивание происходят до добавления ANSI. Правая сторона
 * строки сохраняет свои координаты при любом наборе атрибутов слева.
 */
function draw(segments: Segment[], width: number, color: boolean, surface?: Background): string {
  let rest = width;
  let output = '';

  for (const part of segments) {
    if (rest <= 0) {
      break;
    }

    const size = cells(part.text);
    const text = size > rest ? pad(part.text, rest) : part.text;

    output += paint({ ...part, text }, color, surface);
    rest -= cells(text);
  }

  const fill = ' '.repeat(rest);

  return output + (surface ? paint(segment(fill), color, surface) : fill);
}

const lineWidth = (parts: readonly Segment[]) => parts.reduce((total, part) => total + cells(part.text), 0);

/**
 * Полоса слева отмечает автора и вид сообщения. На минимальной ширине
 * всё место отдаётся самому тексту, чтобы панель оставалась читаемой.
 */
function panelRows(
  lines: Segment[][], width: number, surface: Background, rail: Segment, inset: number,
): HistoryLine[] {
  return lines.map((segments) => ({ segments: inset ? [rail, ...segments] : segments, width, surface }));
}

/**
 * Проза, таблицы и вставки начинают текст с одной колонки. Код оборачивается
 * по клеткам с сохранением пробелов, а цитата сохраняет переносы Markdown.
 */
function markdownRows(entry: Entry, text: string, width: number): HistoryLine[] {
  const offset = width >= 24 ? 3 : 0;
  const available = width - offset;
  const prose = Math.min(available, proseWidth);
  const panel = Math.min(available, panelWidth);
  const gutter = panel >= 12 ? 3 : 0;
  const rows: HistoryLine[] = [];

  for (const block of markdownBlocks(text, entry.style, entry.literal)) {
    let next: HistoryLine[];

    if (block.kind === 'table') {
      next = tableRows(block.table, panel, entry.style);
    } else if (block.kind === 'code') {
      const label = segment(block.language || 'Код', 'dim');
      const source = block.lines.flatMap((line) =>
        wrapSegments(codeLine(line, block.language), panel - gutter, 0, false));

      next = panelRows([[label], ...source], panel, 'code', segment('│  ', 'border'), gutter);
    } else {
      const quoted = block.kind === 'quote';
      const size = quoted ? panel - gutter : prose;
      const lines = block.paragraphs.flatMap(({ segments, indent }) =>
        wrapSegments(segments, size, indent, !entry.literal));

      next = quoted ? panelRows(lines, panel, 'quote', segment('│  ', 'warning'), gutter)
        : lines.map((segments) => ({ segments }));
    }

    if (rows.at(-1)?.segments.length && next[0]?.segments.length) {
      rows.push({ segments: [] });
    }

    for (const line of next) {
      rows.push({ ...line, offset });
    }
  }

  const first = rows[0];

  if (offset && first && !first.surface && entry.style === 'normal' && !entry.literal) {
    first.offset = 0;
    first.segments = [segment('•  ', 'accent'), ...first.segments];
  }

  return rows;
}

/**
 * Законченные сообщения повторно используют раскладку. Изменение текста
 * текущего сообщения или ширины окна заставляет пересчитать его строки.
 */
function messageRows(entry: Entry, width: number): HistoryLine[] {
  const cached = messageCache.get(entry);

  if (cached?.width === width && cached.text === entry.text) {
    return cached.rows;
  }

  const text = entry.text.replace(/^\n+|\n+$/gu, '');
  let rows: HistoryLine[] = [];

  if (text.trim() && entry.style === 'user') {
    const size = width;
    const gutter = size >= 6 ? 3 : 0;
    const lines = text.split('\n').flatMap((line) => wrapSegments([segment(line)], size - gutter));

    rows = panelRows(lines, size, 'user', segment('   '), gutter);

    if (gutter && rows[0]) {
      if (text.startsWith('↪ ')) {
        rows[0].segments = rows[0].segments.map((part) => ({ ...part, style: 'accent' }));
      } else {
        rows[0].segments[0] = segment('›  ', 'bold');
      }
    }
  } else if (text.trim()) {
    rows = markdownRows(entry, text, width);
  }

  messageCache.set(entry, { width, text: entry.text, rows });

  return rows;
}

/**
 * Статус всегда предшествует названию. Счётчик вывода и стрелка находятся
 * в той же строке, которая целиком служит зоной клика для разворота.
 */
function toolRows(block: ToolBlock, available: number): HistoryLine[] {
  const width = Math.min(available, panelWidth);
  const { tool, expanded } = block;
  const cached = toolCache.get(block);

  if (cached?.width === width && cached.tool === tool && cached.expanded === expanded) {
    return cached.rows;
  }

  const output = clean(tool.output).replace(/\n+$/u, '');
  if (tool.change && width >= 12) {
    const state = Object.hasOwn(toolStates, tool.status) ? toolStates[tool.status]! : toolStates.pending!;
    const label = changeLabel(tool.change);
    const room = width - lineWidth(label.slice(1)) - 6;

    label[0]!.text = elide(label[0]!.text, Math.max(4, room));
    const marker = segment(expanded ? '▾ ' : '▸ ', 'accent');
    const segments = [segment('  '), marker, state, segment(' '), ...label];
    const rows: HistoryLine[] = [{ segments, width, block }];

    if (expanded) {
      rows.push(...changeRows(tool.change, width));
      for (const text of output.split('\n')) {
        for (const parts of wrapSegments([segment(text, 'dim')], width)) {
          rows.push({ segments: parts });
        }
      }
    }

    toolCache.set(block, { width, tool, expanded, rows });
    return rows;
  }

  const hasRail = width >= 12;
  const rail = segment('│ ', 'border');
  const state = Object.hasOwn(toolStates, tool.status) ? toolStates[tool.status]! : toolStates.pending!;
  const header = hasRail ? [rail, state] : [state];
  const name = singleLine(tool.name).trim() || 'Инструмент';
  const commandLines = clean(tool.command).split('\n');
  const command = commandLines[0]! + (commandLines.length > 1 ? '…' : '');
  const headWidth = lineWidth(header);
  const nameWidth = Math.min(cells(name), Math.max(6, Math.floor(width / 3)));
  const commandFits = commandLines.length === 1 && cells(command) <= width - headWidth - nameWidth - 4;
  const expandable = Boolean(output || command && !commandFits);
  const count = output ? output.split('\n').length : 0;
  const form = outputPlural.select(count);
  const unit = form === 'one' ? 'строка' : form === 'few' ? 'строки' : 'строк';
  const toggle = expanded ? '▾' : '▸';
  const detail = count ? `${toggle} ${count} ${unit}` : `${toggle} Команда`;
  const short = count && width >= 16 ? `${toggle} ${count}` : toggle;
  const suffix = expandable && width >= headWidth + 2 ? width >= 30 ? `  ${detail} ` : ` ${short}` : '';
  const room = width - headWidth - cells(suffix);
  const title = room > 1 ? ' ' + elide(name, command ? Math.min(room - 1, nameWidth) : room - 1) : '';
  const commandRoom = room - cells(title) - 2;

  header.push(segment(title, 'bold'));

  if (command && commandRoom > 0) {
    header.push(segment('  ' + elide(command, commandRoom), 'dim'));
  }

  if (suffix) {
    const gap = Math.max(0, width - lineWidth(header) - cells(suffix));

    header.push(segment(' '.repeat(gap)), segment(suffix, 'accent'));
  }

  const rows: HistoryLine[] = [{ segments: header, width, surface: 'tool', ...expandable && { block } }];

  if (expanded && expandable) {
    const text = tool.command && (!commandFits || cells(command) > commandRoom)
      ? [...commandLines, ...(output ? ['', ...output.split('\n')] : [])]
      : output.split('\n');
    const gutter = hasRail ? 5 : 0;
    const lines = text.flatMap((line) => wrapSegments([segment(line)], width - gutter, 0, false));

    for (const line of panelRows(lines, width, 'code', segment('│    ', 'border'), gutter)) {
      rows.push(line);
    }
  }

  toolCache.set(block, { width, tool, expanded, rows });

  return rows;
}

/**
 * У группы собственный заголовок. После раскрытия её вызовы сохраняют
 * независимые области клика, а обновления поступают в исходные блоки.
 */
function historyRows(model: ScreenModel, width: number): HistoryLine[] {
  const { entries } = model;
  const rows: HistoryLine[] = [];
  let afterMessage = false;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const following = entries[i + 1];

    if ('tool' in entry && entry.tool.name === 'ask_user_question'
      && (model.panel?.kind === 'question' && !following
        || following && 'text' in following && following.style === 'user'
          && following.text.startsWith('↪ '))) {
      continue;
    }

    if (!('tool' in entry)) {
      const next = messageRows(entry, width);

      if (!next.length) {
        continue;
      }

      if (rows.length) {
        rows.push({ segments: [] });
      }

      for (const row of next) {
        rows.push(row);
      }
      afterMessage = true;
      continue;
    }

    // Отступ нужен только перед первым действием после видимого текста.
    // Пустые фрагменты и скрытые вопросы не меняют границу блока.
    if (afterMessage) {
      rows.push({ segments: [] });
      afterMessage = false;
    }

    const items = [entry];

    if (groupable(entry)) {
      let next = entries[i + 1];
      while (next && groupable(next) && next.tool.name !== 'ask_user_question') {
        items.push(next);
        i += 1;
        next = entries[i + 1];
      }
    }

    if (items.length > 1) {
      const block = actionGroup(items);
      const marker = segment(block.expanded ? '  ▾ ' : '  ▸ ', 'accent');
      const segments = [marker, segment(block.tool.name, 'dim')];

      rows.push({ segments, width, block });
      if (!block.expanded) {
        continue;
      }
    }

    for (const item of items) {
      for (const row of toolRows(item, width)) {
        rows.push(row);
      }
    }
  }

  return rows;
}

/**
 * Модель, папка и задача имеют собственные стили. Длинная задача сокращается
 * первой, а модель остаётся видимой даже в узком терминале.
 */
function footerInfo(model: ScreenModel): Segment[] {
  const fields = [
    segment(model.status?.provider ?? '', 'accent'),
    segment(model.status?.model ?? '', 'accent'),
    segment(model.status?.effort ?? '', 'dim'),
    segment(model.status?.directory ?? '', 'user'),
    segment(model.status?.access ?? '', 'warning'),
    segment(model.task, 'normal'),
  ];
  const info: Segment[] = [];

  for (const part of fields) {
    const text = singleLine(part.text);

    if (text) {
      if (info.length) {
        info.push(segment(' · ', 'border'));
      }

      info.push({ ...part, text });
    }
  }

  return info;
}

/**
 * Правая часть футера резервирует клавиши и предупреждение. При нехватке
 * места оставляет короткую подсказку и обрезает поля слева по графемам.
 */
function footerRow(model: ScreenModel, width: number, older: boolean, tools: boolean): Segment[] {
  const info = footerInfo(model);
  const infoWidth = lineWidth(info);
  const actions = model.toolFocus ? `Enter ${model.toolFocus.expanded ? 'Свернуть' : 'Развернуть'}   Esc Ввод`
    : model.editing ? 'Enter Отправить   Ctrl+C' : 'Ctrl+C Отмена';
  const fullHint = tools ? `Tab Вывод   ${actions}`
    : model.editing && !model.warning ? `${actions}   /help` : actions;
  const shortHint = model.toolFocus ? 'Tab · Enter · Esc' : tools ? 'Tab · Ctrl+C' : 'Ctrl+C';
  const hint = older ? '↓ PgDn · к новым сообщениям' : singleLine(model.hint) || fullHint;
  const warning = model.warning ? elide(`⚠ ${singleLine(model.warning)}`, width) : '';
  const room = width - cells(warning) - (warning ? 2 : 0);
  const keys = cells(hint) + (infoWidth ? infoWidth + 2 : 0) <= room ? hint : older ? '↓ PgDn' : shortHint;
  const help = cells(keys) + (infoWidth ? 8 : 0) <= room ? keys : '';
  const right = [segment(warning, 'warning'), segment(warning && help ? '  ' + help : help, 'dim')];
  const rightWidth = lineWidth(right);
  const gap = rightWidth && infoWidth ? 2 : 0;
  const leftWidth = width - rightWidth - gap;

  if (leftWidth <= 0 || !infoWidth) {
    return [segment(' '.repeat(Math.max(0, width - rightWidth))), ...right];
  }

  const left: Segment[] = [];
  let remaining = leftWidth;

  for (const [index, part] of info.entries()) {
    if (remaining <= 0 || index % 2 === 1 && remaining <= 3) {
      break;
    }

    const text = elide(part.text, remaining);

    left.push({ ...part, text });
    remaining -= cells(text);

    if (text !== part.text) {
      break;
    }
  }

  return [...left, segment(' '.repeat(remaining + gap)), ...right];
}

/**
 * Список использует всю оставшуюся высоту. Область выбора ограничена
 * строками, которые реально попали в кадр.
 */
function renderSelect(
  model: ScreenModel, modal: SelectModal, lines: string[], width: number, height: number,
  inset: number, footer: boolean, history: Frame['history'],
): Frame {
  const inner = width - inset * 2;
  const row = (parts: Segment[]) => ' '.repeat(inset) + draw(parts, inner, model.color) + ' '.repeat(inset);
  const label = height - lines.length > 1;
  const count = Math.min(modal.items.length, height - lines.length - Number(label) - Number(footer));
  const first = Math.max(0, Math.min(modal.offset, modal.selected, modal.items.length - count),
    modal.selected - count + 1);
  const modalWidth = Math.min(inner, 72);

  if (label) {
    lines.push(row([segment(singleLine(modal.title), 'accent')]));
  }

  const select = { row: lines.length + 1, first, count, left: inset + 1, right: inset + modalWidth };

  for (let index = first; index < first + count; index += 1) {
    const selected = index === modal.selected;
    const number = index < 9 && inner >= 24 ? `${index + 1}. ` : '';
    const text = `${selected ? '›' : ' '} ${number}${singleLine(modal.items[index]!)}`;

    const surface = selected ? 'selected' : undefined;

    lines.push(' '.repeat(inset) + draw([segment(text, selected ? 'selected' : 'normal')],
      modalWidth, model.color, surface) + ' '.repeat(width - inset - modalWidth));
  }

  while (lines.length < height - Number(footer)) {
    lines.push(row([]));
  }

  if (footer) {
    const keys = cells(actionHint) <= inner ? actionHint : '↑↓ Enter Esc';
    const position = modal.items.length > count ? `   ${modal.selected + 1}/${modal.items.length}` : '';

    lines.push(row([segment(keys + position, 'dim')]));
  }

  return { lines, cursor: null, history, select };
}

export function composerPadded(width: number, height: number): boolean {
  return width >= paddedMinWidth && height >= 7;
}

/**
 * Уведомление занимает правую часть шапки и оставляет историю на месте.
 * В узком окне сохраняется номер версии, а подпись чата по необходимости сокращается.
 */
function headerParts(model: ScreenModel, width: number, expanded = false): Segment[] {
  const title = singleLine(model.title);
  const brand = segment('DSH', 'heading');
  const version = model.version ? ' v' + singleLine(model.version) : '';
  const label = version + (title ? ` · ${title}` : '');
  const notice = model.update;

  if (!notice || expanded) {
    return [brand, segment(label, 'dim')];
  }

  const full = `↑ Доступна версия ${notice.version}`;
  const badge = cells(full) + 5 <= width ? full : `↑ ${notice.version}`;
  const room = width - cells(badge) - 5;

  if (room < 0) {
    return [brand, segment(label, 'dim')];
  }

  const subtitle = room >= 7 ? elide(label, room) : '';
  const space = ' '.repeat(width - 3 - cells(subtitle) - cells(badge));

  return [brand, segment(subtitle, 'dim'), segment(space), { text: badge, style: 'link', href: notice.href }];
}

/**
 * Строка активности показывает кадр spinner, фаза и время
 * с начала хода. Мост ACP присылает текст и инструменты только после фиксации
 * события сессии, поэтому до первого события эта строка — единственный признак
 * работы. В узком окне счётчик уходит первым, фаза остаётся.
 */
export function activitySegments(busy: ScreenModel['busy'], now: number, width: number): Segment[] {
  if (!busy) {
    return [segment('Ожидание…', 'dim')];
  }

  const elapsed = Math.max(0, now - busy.since);
  const frame = spinner[Math.floor(elapsed / TICK_MS) % spinner.length]!;
  const lead = [segment(frame, 'accent'), segment(` ${singleLine(busy.text)}`, 'dim')];
  const time = segment(elapsedLabel(elapsed), 'dim');
  const gap = width - lineWidth(lead) - cells(time.text) - 2;

  return gap >= 2 ? [...lead, segment(' '.repeat(gap)), time] : lead;
}

/**
 * Режим доступа остаётся рядом с моделью даже на узком экране. Сначала
 * укорачиваем путь, затем прячем задачу и только потом уровень рассуждения.
 */
function statusRow(model: ScreenModel, width: number): Segment[] {
  const { provider, model: name, effort, directory, access } = model.status!;
  const mode = singleLine(access ?? '');
  const sep = segment(' · ', 'border');
  const area = Math.max(0, width - cells(mode) - 3);
  const title = singleLine(name);
  const result: Segment[] = [];

  if (area >= 4) {
    const extra = effort ? singleLine(effort) : '';
    const needed = cells(title) + (extra ? cells(extra) + 3 : 0);

    // В узком окне важнее отличить модели одного исполнителя и видеть
    // текущий уровень. Имя исполнителя всегда остаётся в /status.
    if (provider && cells(singleLine(provider)) + 3 + needed <= area) {
      result.push(segment(singleLine(provider), 'accent'), sep);
    }

    result.push(segment(elide(title, area), 'bold'));

    if (extra && lineWidth(result) + cells(extra) + 3 <= area) {
      result.push(sep, segment(extra, 'dim'));
    }

    const remaining = area - lineWidth(result) - 3;
    if (directory && remaining >= 8) {
      const path = singleLine(directory);
      const limit = model.task && remaining >= 30 ? Math.floor(remaining * 0.55) : remaining;
      const shortened = '…/' + path.split(/[/\\]/u).at(-1);
      const label = cells(path) > limit && cells(shortened) <= limit ? shortened : path;

      result.push(sep, segment(elide(label, limit), 'user'));
    }

    result.push(sep);
  }

  result.push(segment(mode, 'warning'));
  const space = width - lineWidth(result) - 3;

  if (model.task && space >= 8) {
    result.push(sep, segment(elide(singleLine(model.task), space), 'dim'));
  }

  return result;
}

/**
 * Клавиши в нижней строке отражают действие Enter в текущем фокусе.
 * Вопрос и запрос разрешения приоритетнее общих подсказок чата.
 */
function shortcuts(model: ScreenModel, panel: PanelArea | undefined, width: number, older: boolean): string {
  if (panel && model.panel) {
    return panelHint(model.panel, panel, width);
  }
  if (model.toolFocus) {
    return 'Enter раскрыть / свернуть   Tab дальше   Esc к вводу';
  }
  if (model.menu) {
    const { items, selected, scope, partial } = model.menu;
    const action = items[selected]?.action;
    const enter = action === 'open' ? 'открыть' : action === 'insert' ? 'вставить' : 'выбрать';
    const position = items.length ? `${selected + 1}/${items.length}` : '';
    const where = scope === 'skills' ? partial ? 'Неполный список  ' : 'Навыки  '
      : scope === 'provider' ? 'Исполнитель · новый чат  '
      : scope === 'model' ? 'Модели  ' : scope === 'effort' ? 'Рассуждение  '
        : scope === 'mode' ? 'Новая сессия  ' : '';

    if (!action) {
      return 'Esc закрыть';
    }

    const full = `${where}${position}  ↑↓ выбор   Enter ${enter}   Tab дополнить   Esc закрыть`;

    return cells(full) <= width ? full : `↑↓ Enter Esc  ${position}   ${where}`;
  }
  if (older) {
    return '↓ PgDn · к новым сообщениям';
  }
  if (model.hint) {
    return singleLine(model.hint);
  }
  if (model.running) {
    const edit = model.queue.length ? '   ↑ изменить' : '';

    return width < 52 ? 'Enter в очередь  Esc стоп' : `Enter в очередь   Esc стоп${edit}   Tab действия`;
  }

  return model.paused ? '↑ изменить очередь   Enter отправить'
    : '/ команды   $ навыки   Enter отправить   Tab действия   /help';
}

/**
 * История получает оставшиеся строки после ввода и подсказок. Панель запроса
 * и очередь живут над полем и не меняют координаты редактируемого черновика.
 */
export function render(model: ScreenModel, width: number, height: number, now = performance.now()): Frame {
  const inset = width >= 28 ? 2 : 0;
  const inner = width - inset * 2;
  const margin = ' '.repeat(inset);
  const row = (parts: Segment[], bg?: Background) => margin + draw(parts, inner, model.color, bg) + margin;
  const lines: string[] = [];
  const footer = height >= 4;
  const history = { top: 0, max: 0, page: 0 };
  const card = model.update && !model.entries.length && !model.modal && !model.panel && !model.busy
    ? updateCard(model.update, model.version, inner, height, Boolean(model.menu), model.color) : [];

  if (height >= 2 && (!model.panel || height >= 8)) {
    lines.push(row(headerParts(model, inner, card.length > 0)));
  }

  if (model.modal) {
    return renderSelect(model, model.modal, lines, width, height, inset, footer, history);
  }

  if (height >= 10 && inset) {
    lines.push(row([]));
  }
  for (const parts of card) {
    lines.push(row(parts));
  }

  const withStatus = Boolean(model.status?.access) && height >= 9;
  const foot = Number(footer) + Number(withStatus);
  const choosing = model.panel?.focus === 'options';
  const padded = composerPadded(width, height) && !choosing;
  const composer = inputLines(model, width, padded);
  const cursorLine = caretRow(composer, model.caret);
  const available = height - lines.length - foot - 2 * Number(padded);
  const maxInput = Math.min(5, Math.max(1, available - (model.panel ? 5 : 2)));
  const inputStart = Math.max(0, Math.min(cursorLine, composer.length - maxInput));
  const input = choosing ? [] : composer.slice(inputStart, inputStart + maxInput);
  const lower: string[] = [];
  const room = available - input.length;
  let queueRow: number | undefined;
  let panel: PanelArea | undefined;
  let menu: MenuArea | undefined;

  if (model.panel) {
    const draft = choosing && model.input && room >= 7;
    const dialog = dialogRows(model.panel, inner, room - Number(Boolean(draft)));

    panel = dialog.area;
    for (const line of dialog.lines) {
      lower.push(row(line.segments, line.surface));
    }
    if (draft) {
      lower.push(row([segment('Черновик  ', 'dim'), segment(singleLine(model.input))], 'composer'));
    } else if (model.panel.focus === 'draft' && lower.length < room) {
      lower.push(row([segment('Вопрос ждёт ответа', 'warning'), segment(' · Shift+← или F4', 'dim')]));
    }
  } else {
    if (model.running && model.busy && room > 0) {
      const activityWidth = Math.min(inner, cells(singleLine(model.busy.text)) + 15);

      lower.push(row(activitySegments(model.busy, now, activityWidth)));
      if (model.busy.detail && room > 2) {
        const detail = elide(singleLine(model.busy.detail), inner - 4);

        lower.push(row([segment('  └ ', 'border'), segment(detail, 'dim')]));
      }
    }

    if (model.jobs.length && lower.length + Number(model.queue.length > 0) < room) {
      const label = `В фоне ${model.jobs.length}  ·  `;
      const command = elide(singleLine(model.jobs.at(-1)!), inner - cells(label));

      lower.push(row([segment(label, 'accent'), segment(command, 'dim')]));
    }
  }

  if (model.queue.length && lower.length < room) {
    const queued = model.paused ? 'На паузе' : 'В очереди';
    const text = `${queued} ${model.queue.length}  ›  `;
    const preview = elide(singleLine(model.queue.at(-1)!), inner - cells(text));

    lower.push(row([segment(text, 'accent'), segment(preview, 'dim')]));
    queueRow = lines.length + room;
  }

  if (model.menu && !model.panel && lower.length < room) {
    const { rows, first, count } = menuRows(model.menu, inner, room - lower.length);

    for (const { active, parts } of rows) {
      lower.push(row(parts, active ? 'choice' : undefined));
    }
    if (!count) {
      lower.push(row([segment(model.menu.message, 'dim')]));
    }
    if (queueRow) {
      queueRow -= count || 1;
    }
    menu = {
      menu: model.menu, row: lines.length + room - (count || 1) + 1,
      first, count, left: inset + 1, right: width - inset,
    };
  }
  history.page = room - lower.length;
  const transcript = historyRows(model, inner);
  const tools: ToolArea[] = [];
  history.max = Math.max(0, transcript.length - history.page);
  history.top = Math.min(model.scroll ?? history.max, history.max);

  for (const [index, entry] of transcript.slice(history.top, history.top + history.page).entries()) {
    const { block, segments, offset = 0 } = entry;
    const visibleWidth = Math.min(inner - offset, entry.width ?? lineWidth(segments));
    const focused = block && model.toolFocus === block;
    const start = inset + offset;

    if (block) {
      tools.push({
        block, row: lines.length + 1, left: start + 1,
        right: start + visibleWidth, index: history.top + index,
      });
    }

    const parts = focused && visibleWidth >= 12 ? [segment('▐ ', 'accent'), ...segments.slice(1)] : segments;

    lines.push(' '.repeat(start) + draw(parts, visibleWidth, model.color,
      focused ? 'selected' : entry.surface) + ' '.repeat(width - start - visibleWidth));
  }

  while (lines.length < height - input.length - foot - 2 * Number(padded) - lower.length) {
    lines.push(row([]));
  }

  if (panel) {
    panel.row = lines.length + 1;
  }
  lines.push(...lower);

  const edge = model.editing ? segment('  ') : segment('│ ', 'border');
  if (padded) {
    lines.push(row([], model.editing ? 'composer' : undefined));
  }
  const inputRow = lines.length + 1;

  for (const line of input) {
    const prefix = model.editing && line === composer[0] && width >= 6 ? model.prompt : '';
    const content = model.editing
      ? [segment(prefix, 'bold'), segment(line.text.slice(prefix.length), 'normal')]
      : activitySegments(model.busy, now, inner - 4 * Number(padded));

    if (model.editing && !model.input && model.prompt === '› ') {
      const prompt = model.panel?.focus === 'custom' ? 'Свой ответ…'
        : model.running ? 'Добавьте сообщение в очередь…' : 'Спроси что угодно…';

      content.push(segment(prompt, 'dim'));
    }

    lines.push(padded ? margin + paint(edge, model.color, 'composer')
      + draw(content, inner - 4, model.color, 'composer')
      + paint(segment('  '), model.color, 'composer') + margin : row(content));
  }

  if (padded) {
    lines.push(row([edge], 'composer'));
  }

  const older = history.top < history.max;

  if (withStatus) {
    lines.push(row(statusRow(model, inner)));
  }

  if (footer) {
    lines.push(row(withStatus || panel || model.running || menu
      ? [segment(shortcuts(model, panel, inner, older), 'dim')]
      : footerRow(model, inner, older, tools.length > 0)));
  }

  const currentLine = composer[cursorLine]!;
  const editing = model.editing && !choosing;
  const cursor = editing && model.toolFocus === null ? {
    row: inputRow + cursorLine - inputStart,
    column: currentLine.columns[model.caret - currentLine.start] ?? 1,
  } : null;

  return {
    lines, cursor, history, tools, panel, menu, queueRow,
    input: editing ? { row: inputRow, lines: input } : undefined,
  };
}

/**
 * Позиционирование каждой строки отдельно исключает перенос на следующую строку
 * и прокрутку при попадании в правый нижний угол.
 */
export function diff(previous: string[] | null, next: Frame): string {
  const repaint = !previous || previous.length !== next.lines.length;
  let output = repaint ? '\x1b[H' : '';

  for (const [index, line] of next.lines.entries()) {
    if (repaint || previous[index] !== line) {
      output += `\x1b[${index + 1};1H\x1b[K${line}`;
    }
  }

  if (next.cursor === null) {
    return output + '\x1b[?25l';
  }

  return output + `\x1b[${next.cursor.row};${next.cursor.column}H\x1b[?25h`;
}

export function full(next: Frame): string {
  return diff(null, next);
}
