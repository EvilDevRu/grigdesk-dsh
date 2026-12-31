import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';

import { answerQuestions, permissionPanel, toolDisplay } from './chatActions.ts';
import { openChatAcp, record, type AcpPeer } from './chatAcp.ts';
import {
  configChoice, middleEffort, modelId, readSelection, resolveChatOption, startupEffort, startupModel,
  writeSelection,
} from './chatModels.ts';
import { chatHelp, createChatProfile, type ChatOptions } from './chatProfile.ts';
import {
  accessChoices, chooseTarget, modeChoices, modeDetails, providerChoices, providerDetail, type ChatTarget,
} from './chatProviders.ts';
import { CREDENTIAL_NAMES } from './credentials.ts';
import type { MediaTool } from './media/catalog.ts';
import { runMedia } from './media/client.ts';
import { mediaFormat, mib, readReference } from './media/files.ts';
import type { MenuOption, SkillCatalog } from './tui/completion.ts';
import type { Style } from './tui/palette.ts';
import { elapsedLabel, type ToolBlock } from './tui/screen.ts';
import { clean, singleLine } from './tui/text.ts';
import { createTuiView, type Choice, type TuiView } from './tui/view.ts';
import { checkChatUpdate, type UpdateTarget } from './updateCheck.ts';

export { resolveChatOption } from './chatModels.ts';

interface ConnectedChat {
  target: ChatTarget;
  cancel(): void;
  close(): Promise<void>;
  run(): Promise<ChatTarget | undefined>;
}

export interface TrackedTool {
  event: Record<string, unknown>;
  block: ToolBlock;
}

const abortOutcome = { outcome: { outcome: 'cancelled' } };
/** Фаза строки активности, пока модель работает вне инструментов. */
const modelPhase = 'Ответ модели…';
/** Фаза после Ctrl+C: Harness закрывает ход не сразу, и строка обязана показать, что отмена принята. */
const cancelPhase = 'Отмена…';
const effortDetails = new Map([
  ['default', 'По умолчанию для модели'],
  ['off', 'Без дополнительных рассуждений'],
  ['low', 'Для простых задач'],
  ['medium', 'Умеренная глубина рассуждения'],
  ['high', 'Для сложных задач'],
  ['xhigh', 'Очень высокая глубина рассуждения'],
  ['max', 'Максимальная глубина рассуждения'],
]);

/**
 * Сокращение домашнего пути применяется только в футере. Проверка границы
 * каталога сохраняет абсолютный путь для соседней папки с похожим именем.
 */
function displayDirectory(cwd: string): string {
  const fromHome = relative(homedir(), cwd);

  return fromHome === '' ? '~'
    : isAbsolute(fromHome) || fromHome === '..' || fromHome.startsWith('..' + sep) ? cwd
    : '~' + sep + fromHome;
}

/** Мост закрывает вызов только результатом; отменённые вручную вызовы помечает терминал. */
function finishedTool(event: Record<string, unknown>): boolean {
  return event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled';
}

/**
 * Фаза строки активности называет последний незавершённый инструмент сессии, а пока
 * таких нет — ожидание модели. Читаются все отслеживаемые вызовы, потому что при
 * параллельных инструментах завершение одного не останавливает остальные.
 */
export function toolPhase(tracked: Map<string, TrackedTool>): string {
  let title = '';

  for (const { event } of tracked.values()) {
    if (!finishedTool(event)) {
      title = typeof event.title === 'string' && event.title.trim() ? event.title.trim() : 'инструмент';
    }
  }

  return title ? `Выполняет ${title}…` : modelPhase;
}

/**
 * Список получает очищенные имена. Esc сохраняет текущее значение настройки,
 * а для первого запуска позволяет выйти до подключения к провайдеру.
 */
async function pick<Value extends string>(
  view: TuiView, title: string, choices: readonly Choice<Value>[], current?: Value,
): Promise<Value | undefined> {
  return await view.pick(title, choices.map((item) => ({ ...item, name: clean(item.name) })), current);
}

/**
 * Меню опирается на свежие options ACP. Имя для показа и аргумент команды
 * разделены, поэтому локализованная подпись не меняет идентификатор модели.
 */
function menuOptions(config: unknown, id: string, safe: (text: string) => string): MenuOption[] {
  const { current, choices } = configChoice(config, id);

  return choices.flatMap(({ value, name }) => {
    const key = id === 'model' ? modelId(value) : value || 'default';

    // Аргумент попадёт в редактируемое поле и историю. Значение с ключом
    // или управляющими символами нельзя вернуть в команду без искажения.
    if (!key || singleLine(safe(key)) !== key || /[\u202a-\u202e\u2066-\u2069]/u.test(key)) {
      return [];
    }

    const label = singleLine(safe(!name || name === value ? key : name));
    const detail = id === 'model' ? key : effortDetails.get(key) ?? key;

    return [{
      value: key, name: label, detail: label === detail ? '' : detail,
      current: value === current,
    }];
  });
}

/**
 * Через ACP запрашиваем только описания. Имя должно соответствовать синтаксису
 * /имя в tool-skill, а текст описания не может управлять терминалом.
 */
async function loadSkills(client: AcpPeer, sessionId: string, safe: (text: string) => string) {
  const result = await client.request('_grigdesk/terminal/skills', { sessionId }, 8000);

  if (!Array.isArray(result.skills)) {
    throw new Error('Harness не вернул каталог навыков.');
  }

  const catalog: SkillCatalog = { skills: [], incomplete: result.incomplete === true };
  for (const { name, description } of result.skills.map(record)) {
    if (typeof name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) && safe(name) === name) {
      const text = typeof description === 'string' ? singleLine(safe(description)) : '';
      const summary = text.replace(/[\u202a-\u202e\u2066-\u2069]/gu, '').replace(/\s+/gu, ' ').trim();

      catalog.skills.push({ name, description: summary });
    }
  }

  return catalog;
}

/**
 * Терминал управляет вводом и подтверждениями, а ACP владеет сессиями, каталогом
 * и ходами. Завершение ввода закрывает дочерний процесс и временный профиль.
 */
export async function runTerminalChat(
  options: ChatOptions, launcher: string[], updateTarget?: UpdateTarget,
): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Для dsh chat откройте интерактивный терминал.');
  }

  let view: TuiView;
  const stop = new AbortController();
  let exitCode = 0;
  let turn: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeChat: ConnectedChat | undefined;
  let failure: string | undefined;

  // При смене подключения могут одновременно существовать два профиля.
  // Их ошибки и весь вывод проходят через один фильтр ключей.
  const secrets = CREDENTIAL_NAMES.map((name) => process.env[name])
    .filter((key): key is string => Boolean(key)).sort((a, b) => b.length - a.length);
  const safe = (value: string) => secrets.reduce((text, key) => text.replaceAll(key, '[ключ скрыт]'),
    clean(value));
  const print = (value: string, style?: Style, literal?: boolean) => view.print(safe(value), style, literal);

  /**
   * Ctrl+C отменяет активный ход. Повторное прерывание или истечение срока
   * отмены закрывает соединение, чтобы следующий запрос не попал в старый ход.
   */
  function interrupt(): void {
    if (turn && !turn.signal.aborted && activeChat) {
      turn.abort();
      activeChat.cancel();
      view.busy(cancelPhase);
      timer = setTimeout(() => {
        exitCode = 130;
        stop.abort();
      }, 5000);
      return;
    }

    exitCode = 130;
    stop.abort();
  }

  const terminate = () => {
    exitCode = 143;
    stop.abort();
  };

  process.on('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  view = createTuiView({
    stdin: process.stdin, stdout: process.stdout, signal: stop.signal, onInterrupt: interrupt,
    redact: safe,
    title: 'Терминальный чат', version: updateTarget?.binaryVersion, noUpdateCheck: options.noUpdateCheck,
  });

  if (updateTarget && !options.noUpdateCheck) {
    void checkChatUpdate(updateTarget, stop.signal, view.updateNotice);
  }

  try {
    let target = await chooseTarget(view, { ...options, cwd: await realpath(options.cwd) });

    while (!stop.signal.aborted && target) {
      view.commands(null);
      view.busy('Подключение…');
      // У --schedule допустим только один профиль. При /clear его планировщик
      // должен завершиться до запуска нового процесса в той же папке.
      if (activeChat && target.schedule) {
        await activeChat.close();
        activeChat = undefined;
        view.clear();
      }

      const previous: ConnectedChat | undefined = activeChat;
      try {
        activeChat = await connect(target);
      } catch (error) {
        if (!previous || stop.signal.aborted) {
          throw error;
        }

        print(`Не удалось переключиться · ${(error as Error).message}`, 'error', true);
        view.note('Текущая сессия сохранена.');
        activeChat = previous;
      }

      if (previous && activeChat !== previous) {
        const changed = previous.target.provider !== target.provider;
        await previous.close();
        if (changed || previous.target.mode === target.mode) {
          view.clear(changed);
        }
        if (changed) {
          const { provider } = target;
          const label = providerChoices.find(({ value }) => value === provider)!.name;

          view.note(`Исполнитель · ${label} · новый чат. Вернуться можно через /provider и /resume.`);
        } else if (previous.target.mode !== target.mode) {
          view.note('Режим доступа изменён · открыта новая сессия.');
        }
      }

      target = await activeChat.run();
    }
  } catch (error) {
    if (!stop.signal.aborted) {
      failure = safe(`Ошибка чата · ${(error as Error).message}`);
      return 1;
    }
  } finally {
    clearTimeout(timer);
    view.close(failure);
    stop.abort();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    await activeChat?.close();
  }

  return exitCode;

  /**
   * Старый процесс остаётся доступен, пока новый не подтвердит сессию и модель.
   * Вызовы, разрешения, инструменты и настройки принадлежат только своему ACP.
   */
  async function connect(options: ChatTarget): Promise<ConnectedChat> {
    const { provider, mode } = options;
    const modes = accessChoices(options, provider);
    const choices = await Promise.all(providerChoices.map(async (choice) => ({
      ...choice, saved: await readSelection(choice.value),
    })));
    const { saved, name: connection } = choices.find((item) => item.value === provider)!;
    const profile = await createChatProfile(options, provider, mode, stop.signal, saved.model);
    let peer: AcpPeer | undefined;
    let sessionId: string | undefined;
    let config: unknown;
    let approvalQueue: Promise<unknown> = Promise.resolve();
    const tools = new Map<string, Map<string, TrackedTool>>();
    const tasks = new Map<string, string>();

    /**
     * Закончившийся ход не ждёт результата инструмента: при отмене или сбое мост может
     * не прислать tool/result, и вызов навсегда остался бы «в работе» — вечный «◌» в ленте
     * и ложная фаза в следующем ходе. Такие вызовы помечаются отменёнными; поздний
     * результат инструмента всё равно перезапишет статус.
     */
    function cancelPendingTools(): void {
      for (const tracked of tools.get(sessionId ?? '')?.values() ?? []) {
        if (!finishedTool(tracked.event)) {
          tracked.event = { ...tracked.event, status: 'cancelled' };
          view.tool(toolDisplay(tracked.event, safe), tracked.block);
        }
      }
    }

    const jobs = new Map<string, string>();
    const access = modeChoices.find(({ value }) => value === mode)!.name;

    /**
     * Строка состояния и меню показывают только подтверждённые параметры ACP.
     * Во время подключения сохраняем настройки предыдущего чата до смены сессии.
     */
    function updateStatus(): string {
      const model = configChoice(config, 'model').current;
      const effort = configChoice(config, 'reasoning_effort').current;
      const level = effort === '' ? 'default' : effort;
      const name = model ? connection + ' · ' + modelId(model) : connection;
      const title = level ? name + ' · ' + level : name;

      if (activeChat?.target !== options) {
        return title;
      }

      view.status({
        provider: model ? connection : undefined,
        model: safe(model ? modelId(model) : connection),
        effort: level ? safe(level) : undefined,
        directory: safe(displayDirectory(options.cwd)),
        access,
      });

      const active = peer;
      const id = sessionId;

      if (active && id) {
        view.commands({
          glm: provider === 'glm',
          vision: Boolean(model && profile.vision?.has(modelId(model))),
          provider: choices.map(({ value, name, saved }) => ({
            value, name, current: value === provider,
            detail: safe(providerDetail(value, value === provider && model
              ? { model: modelId(model), effort } : saved)),
          })),
          model: menuOptions(config, 'model', safe),
          effort: menuOptions(config, 'reasoning_effort', safe),
          mode: modes.map((choice) => ({
            ...choice, current: choice.value === mode, detail: modeDetails[choice.value],
          })),
          skills: () => loadSkills(active, id, safe),
        });
      }

      return title;
    }

    const close = () => void peer?.close();

    /**
     * Закрываем и неуспешный запуск. Перед остановкой снимаем привязку
     * сессии, чтобы запоздалое событие не изменило новый экран.
     */
    async function dispose(): Promise<void> {
      stop.signal.removeEventListener('abort', close);
      sessionId = undefined;
      try {
        await peer?.close();
      } finally {
        await profile.cleanup();
      }
    }

    try {
      stop.signal.throwIfAborted();
      const client = openChatAcp({
        command: process.execPath, args: [...launcher, ...profile.args], cwd: options.cwd, env: profile.env,
        update: ({ sessionId: incoming, update: payload }) => {
          if (typeof incoming !== 'string' || incoming !== sessionId) {
            return;
          }

          const update = record(payload);
          const content = record(update.content);

          if (update.sessionUpdate === 'config_option_update') {
            config = update.configOptions;
            updateStatus();
          } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            const id = update.toolCallId;

            if (typeof id !== 'string') {
              return;
            }

            const tracked = tools.get(incoming) ?? new Map<string, TrackedTool>();
            tools.set(incoming, tracked);
            const previous = tracked.get(id);
            // Частичное обновление дополняет исходные аргументы для запроса разрешения.
            const event = { ...previous?.event, ...update };
            const block = view.tool(toolDisplay(event, safe), previous?.block);

            tracked.set(id, { event, block });

            if (turn && !turn.signal.aborted) {
              const active = [...tracked.values()].filter((item) => !finishedTool(item.event));
              const latest = active.at(-1)?.block.tool;
              const detail = latest?.command || latest?.change?.path || '';
              const count = active.length > 1 ? `В работе ${active.length} · ` : '';

              view.busy(safe(toolPhase(tracked)), count + detail);
            }
          } else if ((update.sessionUpdate === 'agent_thought_chunk'
            || update.sessionUpdate === 'agent_message_chunk') && typeof content.text === 'string') {
            const messageId = typeof update.messageId === 'string' ? update.messageId : undefined;
            const kind = update.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'text';

            view.stream(content.text, messageId, kind);
          } else if (update.sessionUpdate === 'user_message_chunk'
            && !turn && typeof content.text === 'string') {
            // Собственный запрос уже показан при отправке. Здесь отображается история при resume.
            print(content.text, 'user');
            const task = safe(content.text.trim().split('\n')[0] ?? '');

            tasks.set(incoming, task);
            view.task(task);
          }
        },
        child: (params) => {
          if (params.sessionId === sessionId) {
            print(`· ${String(params.name)} · ${String(params.status)}\n${String(params.text ?? '')}`, 'dim');
          }
        },
        job: (params) => {
          if (params.sessionId !== sessionId || typeof params.id !== 'string') {
            return;
          }

          if (params.active === true && typeof params.command === 'string') {
            jobs.set(params.id, safe(params.command));
          } else {
            jobs.delete(params.id);
          }

          view.jobs([...jobs.values()]);
        },
        media: async (params) => {
          const current = turn;
          const route = profile.media;

          if (!route || !current || current.signal.aborted || !sessionId || params.sessionId !== sessionId) {
            return { ok: false, error: 'Нет действующего хода с доступом к генерации.' };
          }

          return runMedia({
            route, key: profile.credential, roots: [options.cwd, ...options.writableRoots ?? []],
            folder: options.cwd, signal: AbortSignal.any([current.signal, stop.signal]),
            confirm: (summary, signal) => {
              const pending = approvalQueue.then(async () => {
                if (current !== turn || signal.aborted) {
                  return false;
                }

                const answer = await view.interact({
                  kind: 'permission', options: [],
                  title: 'Отправить данные и потратить квоту один раз?', detail: safe(summary),
                }, signal);

                return answer.selected[0] === 0 && current === turn && !signal.aborted;
              });
              approvalQueue = pending.catch(() => false);

              return pending;
            },
          }, params.name as MediaTool, record(params.args));
        },
        question: (params) => {
          const current = turn;
          const pending = approvalQueue.then(async () => {
            if (!current || current !== turn || current.signal.aborted || params.sessionId !== sessionId
              || !Array.isArray(params.questions)) {
              return { answers: [] };
            }

            return answerQuestions(view, params.questions, current.signal, safe);
          });
          approvalQueue = pending.catch(() => {});

          return pending;
        },
        approve: (params) => {
          const currentTurn = turn;
          const answer = approvalQueue.then(async () => {
            if (!currentTurn || currentTurn !== turn || currentTurn.signal.aborted
              || params.sessionId !== sessionId) {
              return abortOutcome;
            }

            const choices = Array.isArray(params.options) ? params.options.map(record) : [];
            const allow = choices.find(({ kind }) => kind === 'allow_once');
            const reject = choices.find(({ kind }) => kind === 'reject_once');
            let approved = false;

            if (mode !== 'read-only' && typeof allow?.optionId === 'string') {
              const detail = record(params.toolCall);
              const tool = typeof detail.toolCallId === 'string' && sessionId
                ? tools.get(sessionId)?.get(detail.toolCallId)?.event : undefined;
              const event = { ...tool, ...detail };

              if (mode === 'ask' && (!tool || finishedTool(tool) || !event.rawInput)) {
                return abortOutcome;
              }

              const spec = permissionPanel(event, options.cwd, safe);
              const result = await view.interact(spec, currentTurn.signal);
              approved = result.selected[0] === 0 && currentTurn === turn && !currentTurn.signal.aborted;
              if (!approved) {
                view.note('Действие отклонено.');
              }
            }

            const id = approved ? allow?.optionId : reject?.optionId;

            return typeof id === 'string' ? { outcome: { outcome: 'selected', optionId: id } } : abortOutcome;
          });

          approvalQueue = answer.catch(() => abortOutcome);

          return answer;
        },
      });
      peer = client;
      stop.signal.addEventListener('abort', close, { once: true });

      const init = await client.request('initialize', {
        protocolVersion: 1, clientCapabilities: {},
      }, 90000);

      if (init.protocolVersion !== 1) {
        throw new Error('Harness вернул неподдерживаемую версию ACP.');
      }

      const workspace = { cwd: options.cwd, mcpServers: [] };

      /**
       * Новый процесс обязан подтвердить установку проверки до первого хода.
       * При продолжении сессии проверяем также сохранённые права этой сессии.
       */
      async function ready(id: string): Promise<void> {
        if (options.schedule || mode === 'ask') {
          const result = await client.request('_grigdesk/terminal/ready', { sessionId: id });

          if (mode === 'ask' && result.askBeforeChanges !== true) {
            throw new Error('Harness не подтвердил режим «Спрашивать».');
          }
        }
      }

      /**
       * Продолжение выбирает только сессии этой рабочей папки. При отказе
       * открыть другую сессию текущая привязка и её параметры сохраняются.
       */
      async function resume(id: string): Promise<void> {
        const previous = sessionId;
        const previousConfig = config;
        sessionId = id;

        try {
          const resumed = await client.request('session/resume', { ...workspace, sessionId: id });
          await ready(id);
          config = resumed.configOptions;

          const { current, choices } = configChoice(config, 'model');

          const migrated = current && resolveChatOption('model', choices, current);

          if ((previous || !options.model) && migrated && migrated !== current) {
            await selectConfig('model', 'Модель', migrated);
          }
        } catch (error) {
          sessionId = previous;
          config = previousConfig;
          view.task(previous ? tasks.get(previous) ?? '' : '');
          throw error;
        }

        if (previous && previous !== id) {
          await client.request('session/close', { sessionId: previous }, 5000);
          tools.delete(previous);
          jobs.clear();
          view.jobs([]);
        }

        view.task(tasks.get(id) ?? '');
        view.note('Сессия продолжена.');
      }

      /**
       * Каталог параметров принадлежит Harness. После смены модели он заново
       * сообщает допустимые уровни рассуждения и выбранное значение.
       */
      async function selectConfig(id: string, label: string, requested?: string): Promise<string> {
        const { current, choices } = configChoice(config, id);

        if (choices.length === 0) {
          throw new Error(`Harness не предоставил настройку «${label}» для этой сессии.`);
        }

        const value = requested !== undefined ? resolveChatOption(id, choices, requested)
          : await pick(view, label, choices, current);

        if (value === undefined && requested !== undefined) {
          throw new Error(`Недоступное значение «${requested}» для настройки «${label}».`);
        }

        if (value !== undefined && value !== current) {
          const next = await client.request('session/set_config_option', {
            sessionId, configId: id, value,
          });

          if (configChoice(next.configOptions, id).current !== value) {
            throw new Error(`Harness не подтвердил изменение настройки «${label}».`);
          }

          config = next.configOptions;
        }

        const selected = configChoice(config, id).current;

        updateStatus();

        return id === 'model' && selected ? modelId(selected) : selected || 'по умолчанию';
      }

      const availableSessions = async () => {
        const { sessions } = await client.request('session/list', { cwd: options.cwd });

        return Array.isArray(sessions) ? sessions.map(record).flatMap(({ sessionId }) => (
          typeof sessionId === 'string' ? [{ value: sessionId, name: sessionId }] : []
        )) : [];
      };

      if (options.last || options.resume) {
        const target = options.resume ?? (await availableSessions())[0]?.value;

        if (!target) {
          throw new Error('Для этой папки, поставщика и режима пока нет сессий.');
        }

        await resume(target);
      } else {
        const created = await client.request('session/new', workspace, 90000);

        if (typeof created.sessionId !== 'string' || !created.sessionId) {
          throw new Error('Harness не вернул идентификатор сессии.');
        }

        sessionId = created.sessionId;
        config = created.configOptions;
        await ready(sessionId);
      }

      /**
       * Запоминаем только значения, которые вернул Harness. Ошибка записи
       * не отменяет выбор в уже работающем чате и не раскрывает путь к файлу.
       */
      async function remember(): Promise<void> {
        const current = configChoice(config, 'model').current;
        const effort = configChoice(config, 'reasoning_effort').current;

        if (!current) {
          return;
        }

        const model = modelId(current);
        if (!model || singleLine(safe(model)) !== model || effort && singleLine(safe(effort)) !== effort
          || saved.model === model && saved.effort === effort) {
          return;
        }

        try {
          await writeSelection(provider, { model, effort });
          saved.model = model;
          saved.effort = effort;
        } catch {
          view.note('Не удалось запомнить модель и уровень для следующего запуска.');
        }
      }

      /**
       * В каталоге новой модели могут исчезнуть некоторые уровни. При ручном
       * переключении сохраняем прежний уровень, только если он всё ещё доступен.
       */
      async function changeModel(arg?: string): Promise<void> {
        const before = configChoice(config, 'model').current;
        const effort = configChoice(config, 'reasoning_effort').current;
        const name = await selectConfig('model', 'Модель', arg);

        if (before !== configChoice(config, 'model').current) {
          const { choices } = configChoice(config, 'reasoning_effort');
          const next = choices.some(({ value }) => value === effort) ? effort : middleEffort(choices);
          if (next !== undefined) {
            await selectConfig('reasoning_effort', 'Уровень рассуждения', next);
          }
        }

        await remember();
        print(`Модель · ${name}`);
      }

      // При старте нет интерактивного выбора модели. Уровни запрашиваем
      // после применения модели, когда известен её фактический каталог.
      const resumed = Boolean(options.resume || options.last);
      const model = startupModel(config, options, saved, resumed);
      if (model !== undefined) {
        await selectConfig('model', 'Модель', model);
      }
      const effort = startupEffort(config, options, saved, resumed);
      if (effort !== undefined) {
        await selectConfig('reasoning_effort', 'Уровень рассуждения', effort);
      }
      stop.signal.throwIfAborted();
      await remember();

      return {
        target: options, close: dispose, run,
        cancel: () => client.notify('session/cancel', { sessionId }),
      };

      /**
       * Смена модели не прерывает чат. Для другого исполнителя, режима
       * или нового чата управление возвращается циклу подключения.
       */
      async function run(): Promise<ChatTarget | undefined> {
        updateStatus();
        view.task(tasks.get(sessionId ?? '') ?? '');
        view.jobs([...jobs.values()]);
        view.busy(null);

        while (!stop.signal.aborted) {
          const value = (await view.ask('', stop.signal)).trim();
          const [command, ...rest] = value.split(/\s+/u);
          const arg = rest.join(' ') || undefined;

          try {
            switch (command) {
              case '':
                break;
              case '/exit':
                return;
              case '/provider':
              case '/executor': {
                const next = arg ? providerChoices.find(({ value }) => value === arg)?.value
                  : await pick(view, 'Исполнитель · новый чат', providerChoices, provider);

                if (!next) {
                  print('Доступные исполнители · ' + providerChoices.map(({ value }) => value).join(', '),
                    'warning');
                } else if (next === provider) {
                  view.note('Текущий исполнитель · ' + connection);
                } else if (view.hasQueue()) {
                  print('Перед сменой исполнителя верните сообщения из очереди стрелкой ↑.', 'warning');
                } else {
                  const target = await chooseTarget(view, options, next);
                  if (target) {
                    return target;
                  }
                }

                break;
              }
              case '/clear':
              case '/permissions':
              case '/mode': {
                const fresh = command === '/clear';
                const target = fresh ? mode : arg ? modes.find(({ value }) => value === arg)?.value
                  : await pick(view, 'Режим доступа · смена откроет новую сессию', modes, mode);

                if (!target) {
                  print('Доступные режимы · ' + modes.map(({ value }) => value).join(', '), 'warning');
                } else if (target !== mode || fresh) {
                  const current = configChoice(config, 'model').current;

                  return {
                    ...options, resume: undefined, last: false, mode: target,
                    model: current ? modelId(current) : options.model,
                    effort: configChoice(config, 'reasoning_effort').current,
                  };
                }

                break;
              }
              case '/model':
              case '/models':
                await changeModel(arg);
                break;
              case '/effort': {
                const effort = await selectConfig('reasoning_effort', 'Уровень рассуждения', arg);

                await remember();
                print(`Уровень рассуждения · ${effort}`);
                break;
              }
              case '/status':
                print(`${updateStatus()}\n${access} · ${options.cwd}\nСессия ${sessionId}`);
                break;
              case '/update':
                view.showUpdate();
                break;
              case '/skills':
              case '/skill':
                view.note('Для выбора навыка введите $ и начните набирать имя.');
                break;
              case '?':
              case '/help':
                print(`${chatHelp}\n`);
                break;
              case '/resume': {
                const choices = arg ? [] : await availableSessions();

                if (!arg && choices.length === 0) {
                  print('Для этой папки пока нет других сохранённых сессий.\n');
                  break;
                }

                const target = arg ?? await pick(view, 'Продолжить сессию', choices);

                if (target && target !== sessionId) {
                  await resume(target);
                  updateStatus();
                  await remember();
                }

                break;
              }
              default: {
                let prompt = value;

                if (provider === 'glm' && (command === '/plan' || command === '/goal')) {
                  const line = command === '/plan' && arg !== 'off' ? '/plan' : value;
                  const result = await client.request('_grigdesk/terminal/command', { sessionId, line });

                  print(`${String(result.text ?? '')}\n`);
                  if (result.kind !== 'success' || command === '/goal' || !arg || arg === 'off') {
                    break;
                  }

                  prompt = arg;
                }

                turn = new AbortController();
                const started = performance.now();
                const task = safe(prompt.split('\n')[0] ?? '');

                if (sessionId) {
                  tasks.set(sessionId, task);
                }

                view.task(task);
                view.startTurn();
                view.busy(modelPhase);
                let completed = false;

                try {
                  const parts: Record<string, string>[] = [];

                  if (provider === 'qwen' && command === '/image') {
                    const chosen = configChoice(config, 'model').current;
                    const [file, ...question] = value.slice(6).trim().split(/\s+::\s+/u);

                    if (!file || !chosen || !profile.vision?.has(modelId(chosen))) {
                      throw new Error('Нужны модель Qwen со зрением и /image путь [:: вопрос].');
                    }

                    const bytes = await readReference(file, [options.cwd, ...options.writableRoots ?? []],
                      10 * mib, turn.signal);
                    const mimeType = 'image/' + mediaFormat(bytes, false);

                    parts.push({ type: 'image', data: bytes.toString('base64'), mimeType });
                    prompt = question.join(' :: ') || 'Опиши изображение.';
                  }

                  parts.push({ type: 'text', text: prompt });
                  const result = await client.request('session/prompt', {
                    sessionId, prompt: parts,
                  }, 0);

                  completed = !turn.signal.aborted && result.stopReason === 'end_turn';

                  if (completed) {
                    view.note(`Готово · ${elapsedLabel(performance.now() - started)}`);
                  } else if (!turn.signal.aborted) {
                    print(`Ход прерван · ${String(result.stopReason ?? 'нет статуса')}`, 'warning');
                  }
                } finally {
                  view.endTurn(completed);

                  if (turn.signal.aborted) {
                    print('Ход отменён.', 'warning');
                  }

                  cancelPendingTools();
                  turn.abort();
                  turn = undefined;
                  clearTimeout(timer);
                }
              }
            }
          } catch (error) {
            if (!stop.signal.aborted) {
              print((error as Error).message, 'error', true);
            }
          }
        }
      }
    } catch (error) {
      await dispose();
      throw error;
    }
  }
}
