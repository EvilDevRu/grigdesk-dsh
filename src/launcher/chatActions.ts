import { record } from './chatAcp.ts';
import type { Change, Tool } from './tui/actions.ts';
import type { Interaction } from './tui/interaction.ts';
import type { TuiView } from './tui/view.ts';

type Safe = (text: string) => string;
type Data = Record<string, unknown>;

/**
 * Не читаем файлы от имени клиента. Для edit используем буквальные фрагменты
 * из аргументов вызова, для write можем показать только переданное содержимое.
 */
function fileChange(name: string, args: Data, safe: Safe): Change | undefined {
  if (typeof args.file_path !== 'string') {
    return undefined;
  }

  const path = safe(args.file_path);

  if (name === 'edit' && typeof args.old_string === 'string' && typeof args.new_string === 'string') {
    return {
      path, oldText: safe(args.old_string), newText: safe(args.new_string), all: args.replace_all === true,
    };
  }
  if (name === 'write' && typeof args.content === 'string') {
    return { path, newText: safe(args.content), all: false };
  }
}

/**
 * Harness поставляет текст результата в ACP content. При неполном обновлении
 * rawInput по-прежнему описывает показанную команду или замену текста.
 */
export function toolDisplay(event: Data, safe: Safe): Tool {
  const input = record(event.rawInput);
  const name = typeof event.title === 'string' ? event.title : 'Инструмент';
  const shell = event.kind === 'execute' || name === 'bash';
  const command = shell ? input.command : input.file_path ?? input.pattern;
  const content = Array.isArray(event.content) ? event.content.map(record).flatMap((item) => {
    const { text } = record(item.content);

    return typeof text === 'string' ? [text] : [];
  }).join('\n') : '';
  const output = content || (typeof event.rawOutput === 'string'
    ? event.rawOutput : event.rawOutput == null ? '' : JSON.stringify(event.rawOutput, null, 2));

  return {
    name: safe(name),
    command: typeof command === 'string' ? safe(command) : '',
    status: typeof event.status === 'string' ? event.status : '',
    output: safe(output),
    change: fileChange(name, input, safe),
  };
}

/**
 * Управляющие символы не должны скрывать часть команды. Дополнительные поля
 * (в том числе причина и расширение песочницы) остаются в области просмотра.
 */
export function permissionPanel(event: Data, cwd: string, safe: Safe): Interaction {
  const visible = (text: string) => safe(text.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  ));
  const input = record(event.rawInput);
  const name = typeof event.title === 'string' ? event.title : 'инструмент';
  const change = fileChange(name, input, visible);
  const extra = { ...input };
  let title = `Требуется разрешение · ${visible(name)}`;
  let detail = '';

  if (change) {
    title = name === 'write' ? 'Записать файл целиком?' : change.all
      ? 'Заменить все совпадения?' : 'Применить правку?';
    detail = change.path;
    delete extra.file_path;
    if (name === 'edit') {
      delete extra.old_string;
      delete extra.new_string;
      delete extra.replace_all;
    } else {
      delete extra.content;
    }
  } else if ((name === 'bash' || event.kind === 'execute') && typeof input.command === 'string') {
    title = 'Выполнить команду?';
    const directory = typeof input.workdir === 'string' ? input.workdir : cwd;

    detail = `Папка · ${visible(directory)}\n$ ${visible(input.command)}`;
    delete extra.command;
    delete extra.workdir;
  } else if (typeof event.rawInput === 'string') {
    detail = visible(event.rawInput);
  }

  if (Object.keys(extra).length) {
    detail += (detail ? '\n' : '') + visible(JSON.stringify(extra, null, 2));
  }

  if (input.sandbox_permissions !== undefined) {
    title = 'Расширение прав · ' + title;
  }

  return { kind: 'permission', title, detail, change, options: [] };
}

/**
 * Метки выбора возвращаем из исходного запроса, а на экран попадают очищенные
 * подписи. Свободный ответ и обычный черновик имеют независимые редакторы.
 */
export async function answerQuestions(
  view: TuiView, questions: unknown[], signal: AbortSignal, safe: Safe,
): Promise<{ answers: Data[] }> {
  const answers: Data[] = [];

  for (const item of questions) {
    const question = record(item);
    const choices = Array.isArray(question.options) ? question.options.map(record) : [];
    const title = safe(String(question.question ?? 'Вопрос агента'));
    const options = choices.map(({ label, description }) => {
      const suffix = description ? ' — ' + String(description) : '';

      return safe(String(label) + suffix);
    });
    const answer = await view.interact({
      kind: 'question', title, options, multiple: question.multiSelect === true,
      detail: question.detail ? safe(String(question.detail)) : undefined,
    }, signal);

    signal.throwIfAborted();
    const selected = answer.selected.map((index) => choices[index]!.label);
    const reply = [...selected, answer.custom].filter(Boolean).join(', ');

    view.print(`↪ ${title}\n${safe(reply)}`, 'user');
    answers.push({ id: question.id, selected, ...answer.custom ? { custom: answer.custom } : {} });
  }

  return { answers };
}
