/**
 * Контроллер TUI владеет режимами терминала и редактированием, а Harness
 * получает только завершённый ввод, результат выбора или сигнал прерывания.
 */
import type { ReadStream, WriteStream } from 'node:tty';

import { updateCommand, type UpdateNotice } from '../updateCheck.ts';
import {
  applyItem, buildMenu, isChatCommand, menuToken, navigate, type CommandCatalog, type SkillCatalog,
} from './completion.ts';
import { createPanel, type Decision, type Interaction, type Panel } from './interaction.ts';
import { KeyDecoder, type Key } from './keys.ts';
import type { Style } from './palette.ts';
import {
  TICK_MS, amend, append, caretAt, caretRow, composerPadded, createScreen, diff, inputLines, render,
  setInput, type ChatStatus, type Frame, type SelectModal, type Tool, type ToolBlock,
} from './screen.ts';
import { clean, graphemes } from './text.ts';

export interface Choice<Value extends string = string> {
  value: Value;
  name: string;
}

export interface TuiView {
  print(text: string, style?: Style, literal?: boolean): void;
  stream(text: string, messageId?: string, kind?: 'text' | 'thought'): void;
  note(text: string): void;
  tool(tool: Tool, block?: ToolBlock): ToolBlock;
  status(value: ChatStatus): void;
  task(text: string): void;
  jobs(commands: string[]): void;
  busy(text: string | null, detail?: string): void;
  startTurn(): void;
  endTurn(completed: boolean): void;
  interact(spec: Interaction, signal: AbortSignal): Promise<Decision>;
  hint(text: string): void;
  updateNotice(notice: UpdateNotice | null): void;
  showUpdate(): void;
  commands(catalog: CommandCatalog | null): void;
  hasQueue(): boolean;
  clear(resetHistory?: boolean): void;
  ask(prompt: string, signal?: AbortSignal, style?: Style): Promise<string>;
  /** Esc возвращает текущее значение, если оно задано. */
  pick<Value extends string>(
    title: string, choices: readonly Choice<Value>[], current?: Value,
  ): Promise<Value | undefined>;
  confirm(prompt: string, signal?: AbortSignal): Promise<boolean>;
  close(message?: string): void;
}

interface Waiter<T> {
  resolve(value: T): void;
  reject(error: Error): void;
}

interface Modal extends Waiter<string | undefined> {
  screen: SelectModal;
  choices: readonly Choice[];
  current?: string;
}

interface InputWaiter extends Waiter<string> {
  prompt: string;
  signal?: AbortSignal;
}

interface PanelWaiter extends Waiter<Decision> {
  signal: AbortSignal;
  saved?: { input: string; caret: number; history: number };
}

/**
 * Переключает TTY в raw mode на время чата и связывает ввод с последним
 * нарисованным кадром. Ожидание ответа и выбор закрываются вместе с экраном.
 */
export function createTuiView(options: {
  stdin: ReadStream;
  stdout: WriteStream;
  signal: AbortSignal;
  onInterrupt(): void;
  title?: string;
  version?: string;
  noUpdateCheck?: boolean;
  color?: boolean;
  redact?: (value: string) => string;
}): TuiView {
  const { stdin, stdout } = options;
  const redact = options.redact ?? clean;
  const decoder = new KeyDecoder();
  const model = createScreen(options.title);
  model.version = options.version;
  model.editing = false;
  model.color &&= options.color !== false;

  const history: string[] = [];
  let historyIndex = -1;
  let frame: Frame | undefined;
  let drawnModal: Modal | null = null;
  let scheduled = false;
  let closed = false;
  let streaming: { messageId?: string; thought?: ToolBlock } | undefined;
  let modal: Modal | null = null;
  let catalog: CommandCatalog | null = null;
  let skillRequest: Promise<SkillCatalog> | undefined;
  let skills: SkillCatalog | 'error' | 'loading' = 'loading';
  let offerEffort: string | undefined;
  let waiter: InputWaiter | null = null;
  let decision: PanelWaiter | null = null;
  let drawnPanel: Panel | null = null;
  let drawnChoice = -1;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let width = stdout.columns || 80;
  let height = stdout.rows || 24;
  const wasRaw = stdin.isRaw ?? false;
  const wasFlowing = stdin.readableFlowing;

  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.on('data', onData);
  stdin.resume();
  stdout.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h');
  decoder.onFlush(processKeys);
  stdout.on('resize', onResize);
  options.signal.addEventListener('abort', onAbort, { once: true });

  /**
   * Несколько событий ACP и клавиш за один оборот цикла получают один кадр.
   */
  function schedule(): void {
    if (scheduled || closed) {
      return;
    }

    scheduled = true;
    setImmediate(() => {
      scheduled = false;

      if (!closed) {
        let next = render(model, width, height);

        if (model.toolFocus && !next.tools?.some(({ block }) => block === model.toolFocus)) {
          model.toolFocus = null;
          next = render(model, width, height);
        }

        if (modal && next.select) {
          modal.screen.offset = next.select.first;
        }

        if (!modal && model.scroll !== null) {
          model.scroll = next.history.top < next.history.max ? next.history.top : null;
        }

        stdout.write(diff(frame?.lines ?? null, next));
        frame = next;
        drawnModal = modal;
        drawnPanel = model.panel;
        drawnChoice = model.panel?.selected ?? -1;
      }
    });
  }

  function onResize(): void {
    width = stdout.columns || width;
    height = stdout.rows || height;
    frame = undefined;
    schedule();
  }

  function onAbort(): void {
    close();
  }

  function onData(chunk: string): void {
    processKeys(decoder.push(chunk));
  }

  /**
   * Обрабатывает клавиши в порядке передачи, пока Ctrl+C не закрыл терминал.
   */
  function processKeys(keys: readonly Key[]): void {
    for (const key of keys) {
      if (closed) {
        break;
      }

      handle(key);
    }

    if (keys.length) {
      schedule();
    }
  }

  /**
   * Панель вопроса и меню получают навигацию раньше истории. Ввод черновика
   * и подтверждение действий никогда не обрабатывают одно нажатие совместно.
   */
  function handle(key: Key): void {
    if (key.kind === 'ctrl' && (key.key === 'c' || key.key === 'd' && !model.input && !modal)) {
      options.onInterrupt();

      return;
    }

    if (modal) {
      modalKey(modal, key);

      return;
    }

    if (model.panel && panelKey(model.panel, key)) {
      return;
    }

    if (model.menu && menuKey(key)) {
      return;
    }

    if (key.kind === 'pageUp' || key.kind === 'pageDown') {
      scroll((key.kind === 'pageUp' ? -1 : 1) * (frame?.history.page || 1));

      return;
    }

    if (key.kind === 'pointer') {
      if (key.action !== 'press') {
        scroll(key.action === 'up' ? -3 : 3);
      } else if (drawnModal === null && toggleTool(key)) {
        return;
      } else if (!model.panel && key.row === frame?.queueRow) {
        editQueued();
      } else if ((waiter || model.running) && drawnModal === null && frame?.input) {
        const row = frame.input.lines[key.row - frame.input.row];

        if (row && key.column <= width) {
          model.toolFocus = null;
          model.caret = caretAt(row, key.column);
          refreshMenu();
        }
      }

      return;
    }

    if (key.kind === 'tab' && !waiter?.prompt && drawnModal === null) {
      const visible = [...new Set(frame?.tools?.map(({ block }) => block))];
      const index = model.toolFocus ? visible.indexOf(model.toolFocus) : -1;

      model.toolFocus = visible[index + 1] ?? null;
      return;
    }

    if (model.toolFocus) {
      if (key.kind === 'enter') {
        toggleTool();
        return;
      }

      model.toolFocus = null;

      if (key.kind === 'ctrl' && key.key === 'escape') {
        return;
      }
    }

    if (model.running && key.kind === 'ctrl' && key.key === 'escape') {
      options.onInterrupt();
      return;
    }

    if (waiter || model.running) {
      inputKey(key);
      refreshMenu();
    }
  }

  /**
   * Новый запрос навыков принадлежит открытому меню. Запоздалый ответ
   * после Escape, смены сессии или выхода не может вернуть старый список.
   */
  function closeMenu(): void {
    model.menu = null;
    skillRequest = undefined;
    skills = 'loading';
  }

  /**
   * Фильтруем сразу после ввода каждой клавиши, даже если стрелки и Enter
   * пришли одним пакетом. Отрисовка не ждёт ответа на запрос каталога.
   */
  function refreshMenu(keepSelection = false): void {
    const token = catalog && waiter && !waiter.prompt && !model.running && !model.panel && !modal
      ? menuToken(model.input, model.caret) : null;

    if (!catalog || !token) {
      closeMenu();
      return;
    }

    // Быстрый список команд может прийти до навыков. После загрузки выбираем
    // лучшее совпадение, если пользователь ещё не перешёл на другую строку.
    const previous = keepSelection && model.menu?.navigated && model.menu.items[model.menu.selected];
    const next = buildMenu(token, catalog, skills, Boolean(model.update));

    if (previous) {
      const index = next.items.findIndex((entry) =>
        entry.action === previous.action && entry.value === previous.value);

      if (index >= 0) {
        next.selected = index;
        next.navigated = true;
      }
    }
    model.menu = next;
    model.toolFocus = null;

    if (!skillRequest && (token.scope === 'skills' || token.scope === 'commands' && token.query)) {
      const request = catalog.skills();
      skillRequest = request;
      void request.catch(() => 'error' as const).then((result) => {
        if (skillRequest === request && !closed) {
          skills = result;
          refreshMenu(true);
          schedule();
        }
      });
    }
  }

  /**
   * Навигация в меню приоритетнее истории и раскрытия действий. Только
   * команды и готовые настройки можно выполнить одним Enter или кликом.
   */
  function menuKey(key: Key): boolean {
    const menu = model.menu!;
    const empty = menu.scope !== 'commands' && /^\/\S+ +$/u.test(model.input);

    if (key.kind === 'ctrl' && key.key === 'escape') {
      closeMenu();
      if (model.input === '/' || empty) {
        setInput(model, '');
      }
      return true;
    }

    // В частности, /model после выбора модели начинает новую команду,
    // даже если автоматически открылась подсказка /effort.
    if (empty && (key.kind === 'text' || key.kind === 'paste') && key.value.startsWith('/')) {
      setInput(model, '');
      return false;
    }

    // Устаревший ID модели может не совпасть с пунктом списка. Прямой
    // аргумент по-прежнему проверяет selectConfig, включая псевдонимы Flash.
    if (key.kind === 'enter' && !menu.items.length && menu.scope !== 'commands'
      && menu.scope !== 'skills' && /^\/\S+ +\S/u.test(model.input)) {
      return false;
    }

    const action = navigate(menu, key, frame?.menu);
    if (action !== 'apply') {
      return Boolean(action);
    }

    const result = applyItem(menu, key.kind === 'tab');
    if (result) {
      if (result.run && menu.scope === 'model' && model.input.trim() === '/model') {
        offerEffort = menu.items[menu.selected]!.value;
      }

      historyIndex = -1;
      setInput(model, result.input, result.caret);
      if (result.run) {
        submit();
      } else {
        refreshMenu();
      }
    }
    return true;
  }

  /**
   * Клик и Enter работают по последнему кадру. При развороте оставляем
   * место под результат, сохраняя сам блок в видимой части истории.
   */
  function toggleTool(pointer?: Extract<Key, { kind: 'pointer' }>): boolean {
    if (!frame || waiter?.prompt) {
      return false;
    }

    const area = frame.tools?.find(({ block, left, right, row }) =>
      pointer ? pointer.row === row && pointer.column >= left && pointer.column <= right
        : block === model.toolFocus);

    if (!area) {
      return false;
    }

    area.block.expanded = !area.block.expanded;
    model.toolFocus = pointer ? null : area.block;
    const { top, page } = frame.history;

    model.scroll = area.block.expanded ? Math.max(top, area.index - Math.floor(page / 2)) : top;

    return true;
  }

  /**
   * Позиция считается от начала истории, чтобы новые строки ответа
   * не уводили экран от прочитанного места.
   */
  function scroll(delta: number): void {
    if (frame && drawnModal === null) {
      const { max } = frame.history;
      const top = Math.max(0, Math.min(max, (model.scroll ?? max) + delta));

      model.scroll = top === max ? null : top;
    }
  }

  /**
   * Стрелка возвращает последнее ожидающее сообщение в пустое поле. Начатый
   * черновик и собственный ответ на вопрос при этом не перезаписываются.
   */
  function editQueued(): boolean {
    if (model.input || !model.queue.length || model.panel?.focus === 'custom') {
      return false;
    }

    setInput(model, model.queue.pop()!);
    model.paused &&= model.queue.length > 0;
    historyIndex = -1;
    return true;
  }

  /**
   * При открытии вопроса сохраняется обычный редактор. Для собственного
   * ответа временно меняем только его содержимое и позицию курсора.
   */
  function interact(spec: Interaction, signal: AbortSignal): Promise<Decision> {
    if (closed || signal.aborted || decision || !model.running) {
      return Promise.reject(new DOMException('Ответ отменён', 'AbortError'));
    }

    model.panel = createPanel(spec);
    model.toolFocus = null;
    model.scroll = null;
    return new Promise((resolve, reject) => {
      decision = { resolve, reject, signal };
      signal.addEventListener('abort', onPanelAbort, { once: true });
      schedule();
    });
  }

  /**
   * Черновик хранит индекс истории и положение курсора. Переход туда и обратно
   * не превращает выбранный запрос из истории в новый отправленный запрос.
   */
  function restoreDraft(): void {
    if (decision?.saved) {
      setInput(model, decision.saved.input, decision.saved.caret);
      historyIndex = decision.saved.history;
      decision.saved = undefined;
    }
  }

  /**
   * Ответ и отмена снимают одну и ту же подписку. Старая клавиша или abort
   * завершённого хода уже не смогут повлиять на следующий запрос.
   */
  function finishPanel(answer?: Decision): void {
    const active = decision;

    if (!active) {
      return;
    }

    active.signal.removeEventListener('abort', onPanelAbort);
    restoreDraft();
    model.panel = null;
    decision = null;
    if (answer) {
      active.resolve(answer);
    } else {
      active.reject(new DOMException('Ответ отменён', 'AbortError'));
    }
    schedule();
  }

  function onPanelAbort(): void {
    finishPanel();
  }

  /**
   * Нельзя принять разрешение через вставку, цифру или Enter, прилетевший
   * до показа кнопки. Подтверждение сверяется с последним видимым кадром.
   */
  function selectAnswer(panel: Panel): void {
    const index = panel.selected;

    if (panel.kind === 'permission') {
      const area = frame?.panel;
      if (index === 0 && (drawnChoice !== index || !area?.indices.includes(index)
        || area.indices.every((value) => value !== undefined))) {
        return;
      }

      finishPanel({ selected: [index] });
    } else if (index === panel.options.length - 1 && decision) {
      decision.saved = { input: model.input, caret: model.caret, history: historyIndex };
      setInput(model, '');
      historyIndex = -1;
      panel.focus = 'custom';
    } else {
      const selected = panel.checked.size ? [...panel.checked] : [index];

      finishPanel({ selected });
    }
  }

  /**
   * Обычный набор продолжается под ожидающим вопросом. Shift+← или клик
   * переводит фокус на ответ, Esc возвращает его черновику без отправки.
   */
  function panelKey(panel: Panel, key: Key): boolean {
    if (drawnPanel !== panel) {
      return panel.kind === 'permission';
    }

    const area = frame?.panel;
    const escape = key.kind === 'ctrl' && key.key === 'escape';
    const wheel = key.kind === 'pointer' && key.action !== 'press';

    if (area?.max && (key.kind === 'pageUp' || key.kind === 'pageDown' || wheel)) {
      const delta = wheel ? key.action === 'up' ? -3 : 3
        : key.kind === 'pageUp' ? -area.page : area.page;

      panel.scroll = Math.max(0, Math.min(area.max, area.top + delta));
      return true;
    }

    if (panel.focus === 'custom') {
      if (escape) {
        restoreDraft();
        panel.focus = 'options';
      } else if (key.kind === 'enter' && model.input.trim()) {
        finishPanel({ selected: [...panel.checked], custom: model.input.trim() });
      } else if (key.kind !== 'enter') {
        inputKey(key);
      }

      return true;
    }

    if (area && key.kind === 'pointer' && key.action === 'press') {
      const row = key.row - area.row;

      if (row >= 0 && row < area.indices.length) {
        panel.focus = 'options';
        model.toolFocus = null;
        panel.selected = area.indices[row] ?? panel.selected;
        return true;
      }
    }

    if (panel.focus === 'draft') {
      if (key.kind !== 'answer') {
        return false;
      }
      model.toolFocus = null;
      panel.focus = 'options';
      panel.scroll = null;
      return true;
    }

    const count = panel.options.length;
    const index = panel.selected;

    if (escape) {
      if (panel.kind === 'permission') {
        finishPanel({ selected: [1] });
      } else {
        panel.focus = 'draft';
      }
    } else if (key.kind === 'enter') {
      selectAnswer(panel);
    } else if (key.kind === 'up' || key.kind === 'down') {
      panel.selected = (index + (key.kind === 'up' ? -1 : 1) + count) % count;
      panel.scroll = null;
    } else if (panel.kind === 'question' && key.kind === 'text') {
      if (panel.multiple && key.value === ' ' && index < count - 1) {
        if (!panel.checked.delete(index)) {
          panel.checked.add(index);
        }
      } else if (/^[1-9]$/u.test(key.value) && Number(key.value) <= count) {
        panel.selected = Number(key.value) - 1;
        panel.scroll = null;
      }
    }

    return true;
  }

  /**
   * Выбор и подсветка хранятся в одном объекте. Клик проверяется по диапазону
   * показанных строк, а границы клавиш и колеса ограничены списком.
   */
  function modalKey(active: Modal, key: Key): void {
    const { choices, screen } = active;
    const count = choices.length;
    const page = frame?.select?.count || 1;

    switch (key.kind) {
      case 'up':
        screen.selected = (screen.selected - 1 + count) % count;
        break;
      case 'down':
        screen.selected = (screen.selected + 1) % count;
        break;
      case 'home':
        screen.selected = 0;
        break;
      case 'end':
        screen.selected = count - 1;
        break;
      case 'pageUp':
        screen.selected = Math.max(0, screen.selected - page);
        break;
      case 'pageDown':
        screen.selected = Math.min(count - 1, screen.selected + page);
        break;
      case 'ctrl':
        if (key.key === 'escape') {
          finishModal(active, active.current);
        }
        break;
      case 'enter':
        finishModal(active, choices[screen.selected]!.value);
        break;
      case 'text': {
        const index = /^[1-9]$/u.test(key.value) ? Number(key.value) - 1 : -1;

        if (choices[index]) {
          finishModal(active, choices[index].value);
        }
        break;
      }
      case 'pointer': {
        const area = frame?.select;
        const row = key.row - (area?.row ?? 0);

        if (!area || drawnModal !== active || key.column < area.left || key.column > area.right) {
          break;
        }

        if (key.action !== 'press') {
          const delta = key.action === 'up' ? -1 : 1;

          screen.selected = Math.max(0, Math.min(count - 1, screen.selected + delta));
        } else if (row >= 0 && row < area.count) {
          finishModal(active, choices[area.first + row]!.value);
        }
        break;
      }
      default:
    }
  }

  /**
   * Освобождает список до разрешения Promise. Подтверждённую настройку выводит
   * сам чат после ответа Harness.
   */
  function finishModal(active: Modal, value: string | undefined): void {
    modal = null;
    model.modal = null;
    active.resolve(value);
  }

  /**
   * Меняет диапазон между границами графем и ставит курсор после вставленного текста.
   */
  function replace(start: number, end: number, value: string): void {
    const glyphs = graphemes(model.input);
    const prefix = glyphs.slice(0, start).join('') + clean(value);

    setInput(model, prefix + glyphs.slice(end).join(''), graphemes(prefix).length);
    historyIndex = -1;
  }

  /**
   * Стрелки сначала перемещаются между строками черновика. На пустом
   * обычном вводе они открывают историю отправленных запросов.
   */
  function vertical(direction: -1 | 1): void {
    if (direction === -1 && editQueued()) {
      return;
    }

    const lines = inputLines(model, width, composerPadded(width, height));
    const index = caretRow(lines, model.caret);
    const target = lines[index + direction];

    if (historyIndex === -1 && target) {
      const current = lines[index]!;

      const column = current.columns[model.caret - current.start] ?? 1;
      const last = target.start + target.columns.length - 1;
      const nextRow = lines[index + direction + 1];
      const limit = nextRow?.start === last ? Math.max(target.start, last - 1) : last;

      model.caret = Math.min(caretAt(target, column), limit);
    } else if (!waiter?.prompt && model.panel?.focus !== 'custom'
      && history.length && (historyIndex !== -1 || !model.input && direction < 0)) {
      const from = historyIndex === -1 ? history.length : historyIndex;
      const next = Math.max(0, Math.min(history.length, from + direction));

      historyIndex = next === history.length ? -1 : next;
      setInput(model, history[next] ?? '');
    }
  }

  /**
   * Стрелки, Home/End и Delete работают в середине строки и на составных символах.
   */
  function inputKey(key: Key): void {
    if (model.running) {
      model.hint = '';
    }

    const at = model.caret;
    const length = graphemes(model.input).length;

    switch (key.kind) {
      case 'text':
      case 'paste':
        replace(at, at, key.value);
        break;
      case 'backspace':
        replace(Math.max(0, at - 1), at, '');
        break;
      case 'delete':
        replace(at, at + 1, '');
        break;
      case 'left':
        model.caret = Math.max(0, at - 1);
        break;
      case 'right':
        model.caret = Math.min(length, at + 1);
        break;
      case 'home':
        model.caret = 0;
        break;
      case 'end':
        model.caret = length;
        break;
      case 'up':
        vertical(-1);
        break;
      case 'down':
        vertical(1);
        break;
      case 'newline':
        replace(at, at, '\n');
        break;
      case 'enter':
        submit();
        break;
      case 'ctrl':
        switch (key.key) {
          case 'escape':
            replace(0, length, '');
            break;
          case 'a':
            model.caret = 0;
            break;
          case 'e':
            model.caret = length;
            break;
          case 'u':
            replace(0, at, '');
            break;
          case 'k':
            replace(at, length, '');
            break;
          default:
        }
        break;
      default:
    }
  }

  /**
   * Снимает ожидание и очищает поле даже при отмене. Вопрос следующего хода
   * получает пустой ввод и собственную подписку на abort.
   */
  function takeInput(): InputWaiter | null {
    const pending = waiter;

    closeMenu();
    waiter = null;
    pending?.signal?.removeEventListener('abort', onWaiterAbort);
    setInput(model, '');
    historyIndex = -1;
    model.prompt = '› ';
    model.warning = '';
    model.editing = false;

    return pending;
  }

  /**
   * История содержит обычные запросы. Ответы на вопросы видны в транскрипции.
   */
  function submit(): void {
    const value = model.input.trim();

    if (model.running) {
      if (value === '/stop') {
        setInput(model, '');
        options.onInterrupt();
      } else if (value.startsWith('/') && isChatCommand(value.slice(1).split(/\s/u)[0]!)) {
        model.hint = 'Команды доступны после завершения хода. Esc остановить';
      } else if (value) {
        model.queue.push(value);
        setInput(model, '');
        historyIndex = -1;
        model.scroll = null;
      }

      return;
    }

    const pending = takeInput();

    if (value) {
      add(value, 'user');

      if (!pending?.prompt) {
        history.push(value);
      }
    }

    model.scroll = null;
    pending?.resolve(value);
  }

  function onWaiterAbort(): void {
    takeInput()?.reject(new DOMException('Ввод отменён', 'AbortError'));
    schedule();
  }

  /**
   * Пустая подсказка означает обычный запрос, а непустая выводится в истории
   * над полем для уточнения или разрешения.
   */
  function askRaw(
    prompt: string, prefix: string, signal?: AbortSignal, style: Style = 'accent',
  ): Promise<string> {
    if (closed || signal?.aborted) {
      return Promise.reject(new DOMException('Ввод отменён', 'AbortError'));
    }

    if (!prompt && model.queue.length && !model.paused) {
      const value = model.queue.shift()!;

      history.push(value);
      add(value, 'user');
      model.scroll = null;
      return Promise.resolve(value);
    }

    if (prompt) {
      add(prompt, style);
      model.scroll = null;
      model.toolFocus = null;
      model.warning = style === 'warning' ? 'Требуется разрешение' : '';
    }

    model.prompt = prefix;
    model.editing = true;

    // Уровни могут измениться после смены модели. Предлагаем второй шаг
    // лишь после подтверждения выбора самим Harness, не трогая прямой /model ID.
    if (!prompt && offerEffort && !model.input && catalog && catalog.effort.length > 1
      && catalog.model.some((entry) => entry.current && entry.value === offerEffort)) {
      setInput(model, '/effort ');
    }
    offerEffort = undefined;

    return new Promise((resolve, reject) => {
      waiter = { resolve, reject, prompt, signal };
      signal?.addEventListener('abort', onWaiterAbort, { once: true });
      refreshMenu();
      schedule();
    });
  }

  /**
   * Создаёт один объект списка для отрисовки, выбора и привязки координат.
   */
  function pick<Value extends string>(
    title: string, choices: readonly Choice<Value>[], current?: Value,
  ): Promise<Value | undefined> {
    if (closed) {
      return Promise.reject(new DOMException('Выбор отменён', 'AbortError'));
    }

    if (choices.length === 0) {
      return Promise.resolve(current);
    }

    return new Promise((resolve, reject) => {
      const selected = Math.max(0, choices.findIndex((item) => item.value === current));
      const screen = { title, items: choices.map(({ name }) => name), selected, offset: 0 };

      model.modal = screen;
      model.toolFocus = null;
      modal = { screen, choices, current, resolve: resolve as Modal['resolve'], reject };
      schedule();
    });
  }

  /**
   * Вывод отдельного события заканчивает предыдущий поток ответа.
   */
  function add(text: string, style: Style = 'normal', literal = false): void {
    streaming = undefined;
    append(model, text, style, literal);
    schedule();
  }

  /**
   * Строка активности движется собственными тактами: мост ACP присылает текст
   * и инструменты только после фиксации события, поэтому кадр spinner и счётчик
   * секунд обязаны обновляться без внешних событий. Повторный непустой вызов
   * меняет только фазу и сохраняет момент начала хода, ноль останавливает такты.
   * Закрытый экран тактов не заводит, а пока на экране вопрос или разрешение,
   * строка активности скрыта и такту нечего перерисовывать. Момент начала и кадр
   * считаются монотонными часами, как и итоговая длительность хода.
   */
  function setBusy(text: string | null, detail?: string): void {
    if (closed) {
      return;
    }

    if (text === null) {
      model.busy = null;
      clearInterval(ticker);
      ticker = undefined;
    } else if (model.busy) {
      model.busy.text = text;
      model.busy.detail = detail;
    } else {
      model.busy = { text, since: performance.now(), detail };
      ticker = setInterval(() => {
        if (!model.panel && (!model.editing || model.running)) {
          schedule();
        }
      }, TICK_MS);
      ticker.unref();
    }

    schedule();
  }

  /**
   * Новый вызов занимает своё место в истории. Дальнейшие обновления
   * меняют только его содержимое и сохраняют состояние разворота.
   */
  function showTool(tool: Tool, block?: ToolBlock): ToolBlock {
    if (block) {
      block.tool = tool;
    } else {
      block = { tool, expanded: false };
      model.entries.push(block);
      streaming = undefined;
    }

    schedule();

    return block;
  }

  /**
   * ACP может чередовать текст и размышления с одним и тем же messageId.
   * Дополняем только соседние фрагменты одного вида, включая отдельные пробелы
   * и переводы строк. Фильтр ключей применяется и на границе фрагментов.
   */
  function stream(text: string, messageId?: string, kind: 'text' | 'thought' = 'text'): void {
    const previous = streaming?.messageId === messageId ? streaming : undefined;
    const part = clean(text);

    if (!part) {
      return;
    }

    if (kind === 'thought') {
      const block = previous?.thought;
      if (!block && !part.trim()) {
        return;
      }

      const thought = showTool({
        name: 'Размышление',
        command: '',
        status: '',
        output: redact((block?.tool.output ?? '') + part),
      }, block);

      streaming = { messageId, thought };
      return;
    }

    if (previous && !previous.thought) {
      amend(model, part, redact);
    } else {
      append(model, redact(part));
      streaming = { messageId };
    }

    schedule();
  }

  /**
   * Перед выводом ошибки возвращает настройки оболочки и снимает ожидания ввода.
   */
  function close(message?: string): void {
    if (closed) {
      return;
    }

    closed = true;
    const error = new DOMException('Терминальный чат закрыт', 'AbortError');

    onPanelAbort();
    takeInput()?.reject(error);
    modal?.reject(error);
    modal = null;
    clearInterval(ticker);
    ticker = undefined;
    stdin.off('data', onData);
    decoder.dispose();
    stdout.off('resize', onResize);
    options.signal.removeEventListener('abort', onAbort);
    stdin.setRawMode(wasRaw);

    if (!wasFlowing) {
      stdin.pause();
    }

    stdout.write('\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l');

    if (message) {
      stdout.write(message.endsWith('\n') ? message : `${message}\n`);
    }
  }

  if (options.signal.aborted) {
    onAbort();
  }

  schedule();

  return {
    print: add,
    stream,
    note: (text) => add(text, 'dim'),
    tool: showTool,
    status: (value) => {
      model.status = value;
      schedule();
    },
    task: (text) => {
      model.task = text;
      schedule();
    },
    jobs: (commands) => {
      model.jobs = commands;
      schedule();
    },
    busy: setBusy,
    startTurn: () => {
      model.running = true;
      model.editing = true;
      model.toolFocus = null;
      schedule();
    },
    endTurn: (completed) => {
      onPanelAbort();
      model.running = false;
      model.hint = '';
      model.paused = model.queue.length > 0 && (!completed || model.paused);
      setBusy(null);
    },
    interact,
    hint: (text) => {
      model.hint = text;
      schedule();
    },
    updateNotice: (notice) => {
      model.update = notice;
      if (model.menu) {
        refreshMenu(true);
      }
      schedule();
    },
    showUpdate: () => {
      const versionLabel = model.version ? 'DSH v' + model.version + ' · ' : '';

      if (model.update) {
        const { version, href } = model.update;

        const title = `**${versionLabel}Доступна версия ${version}**`;

        add(`${title}\n\nОбновить через npm\n\n    ${updateCommand}\n\n${href}`);
      } else {
        const message = options.noUpdateCheck ? 'Проверка отключена флагом --no-update-check.'
          : 'Нет уведомления о новой версии.';

        add(versionLabel + message, 'dim');
      }
    },
    commands: (next) => {
      catalog = next;
      if (!next) {
        offerEffort = undefined;
      }
      if (model.menu) {
        closeMenu();
        refreshMenu();
        schedule();
      }
    },
    hasQueue: () => model.queue.length > 0,
    clear: (resetHistory = false) => {
      if (resetHistory) {
        history.length = 0;
        historyIndex = -1;
      }

      model.entries.length = 0;
      model.scroll = null;
      model.toolFocus = null;
      streaming = undefined;
      schedule();
    },
    ask: (prompt, signal, style) => askRaw(prompt, '› ', signal, style),
    confirm: async (prompt, signal) => {
      const answer = await askRaw(`${prompt} [y/N]`, 'y/N › ', signal, 'warning');

      return /^(y|д|да)$/iu.test(answer.trim());
    },
    pick,
    close,
  };
}
