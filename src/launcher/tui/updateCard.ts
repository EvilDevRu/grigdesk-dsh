import { updateCommand, type UpdateNotice } from '../updateCheck.ts';
import type { Segment } from './palette.ts';
import { cells, singleLine, wrapSegments } from './text.ts';

/**
 * При входе показываем проверенный выпуск и инструкцию для npm. В маленьком
 * терминале или во время выбора приоритет у ввода, в шапке остаётся ссылка.
 */
export function updateCard(
  notice: UpdateNotice, current: string | undefined, width: number, height: number,
  menu: boolean, color: boolean,
): Segment[][] {
  if (width < 38 || height < (menu ? 21 : 15)) {
    return [];
  }

  const inner = Math.min(78, width - 6);
  const old = current ? singleLine(current) + ' → ' : '';
  const narrow = inner < 48;
  const title: Segment[] = [
    { text: narrow ? '↑ DSH  ' : '↑ Обновление DSH   ', style: 'heading' },
    { text: old, style: 'dim' },
    { text: notice.version, style: 'success', bold: true },
  ];
  const command: Segment[] = [
    { text: narrow ? '' : 'Обновить   ', style: 'dim' },
    { text: updateCommand, style: 'code' },
  ];
  const full = cells(notice.href) + 11 <= inner;
  const target = !full && color ? 'Что нового в DSH ↗' : notice.href;
  const release: Segment[] = [
    { text: full ? 'Изменения  ' : '', style: 'dim' },
    { text: target, style: 'link', href: notice.href },
  ];
  const rows = [title, command, release].flatMap((line) => wrapSegments(line, inner));
  const size = (line: Segment[]) => line.reduce((n, item) => n + cells(item.text), 0);
  const content = Math.max(...rows.map(size));
  const bar = '─'.repeat(content + 4);
  const border = (text: string): Segment => ({ text, style: 'border' });

  if (rows.length + 2 > height - (menu ? 16 : 9)) {
    return [];
  }

  return [
    [border('╭' + bar + '╮')],
    ...rows.map((line) => [border('│  '), ...line, border(' '.repeat(content - size(line)) + '  │')]),
    [border('╰' + bar + '╯')],
  ];
}
