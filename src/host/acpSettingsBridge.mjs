// Приватный stdio-мост связывает ACP SDK с исходным settings controller.
// Расширение tools подключается только к интерактивному профилю терминала.

import { RequestError } from '@agentclientprotocol/sdk';
import { defineTool } from '@deepseek-ai/dsh-tools';

import { installTerminalApprovals } from './toolPermissionGate.mjs';

const terminal = process.env.GRIGDESK_DSH_TERMINAL_CHAT;
const glm = terminal === '1';
const interactive = glm || terminal === 'deepseek' || terminal === 'qwen';
const media = interactive && process.env.GRIGDESK_DSH_TERMINAL_MEDIA
  ? JSON.parse(process.env.GRIGDESK_DSH_TERMINAL_MEDIA) : [];
const askBeforeChanges = glm && process.env.GRIGDESK_DSH_TERMINAL_ASK === '1';

export const name = 'grigdesk-acp-settings';
export const inject = ['settingsController', 'settings',
  ...askBeforeChanges || media.length ? ['tools', 'sandboxPolicy'] : [],
  ...askBeforeChanges ? ['approval'] : []];

/**
 * SDK сохраняет бизнес-причину controller через штатный RequestError.
 * Этот ответ остаётся приватным stdio-протоколом; stack и credentials не добавляются.
 */
async function delegate(operation) {
  try {
    return await operation();
  } catch (error) {
    throw RequestError.internalError({ kind: error.code || 'settings/internal' }, error.message);
  }
}

/**
 * Parser ограничивает только RPC envelope; значения проверяет upstream controller.
 * SDK отвергает неверные params до вызова метода и не выводит их в stdout.
 */
function parameters(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Некорректный запрос private settings');
  }

  return value;
}

/**
 * pi-ai может собрать все реплики в один текст и все размышления в другой.
 * Для экрана возвращаем порядок фрагментов потока только при полном совпадении
 * обоих текстов с итогом Harness. Запись сессии и контекст модели не меняются.
 */
function terminalBlocks({ message: { content }, stream }) {
  const [first, second, ...rest] = content;
  const pair = first?.type === 'text' && second?.type === 'reasoning'
    || first?.type === 'reasoning' && second?.type === 'text';

  if (!pair || !Array.isArray(stream) || rest.some((block) => block.type !== 'tool-call')) {
    return content;
  }

  const parts = [];

  for (const record of stream) {
    if (record.type !== 'text-chunks' && record.type !== 'reasoning-chunks') {
      continue;
    }

    const type = record.type === 'text-chunks' ? 'text' : 'reasoning';
    const text = record.texts.join('');
    const last = parts.at(-1);

    if (last?.type === type) {
      last.text += text;
    } else if (text) {
      parts.push({ type, text });
    }
  }

  const matches = (block) => parts.filter((part) => part.type === block.type)
    .map((part) => part.text).join('') === block.text;

  if (parts.length <= 2 || !matches(first) || !matches(second)) {
    return content;
  }

  return [...parts, ...rest];
}

/**
 * Сервис захватывается при injection и остаётся тем же владельцем namespaces.
 * Обе операции доступны host-клиенту до любой рабочей session/prompt.
 */
export function apply(ctx) {
  const controller = ctx.settingsController;

  ctx.provide('grigdeskAcpSettingsBridge', {
    capabilities: { 'grigdesk.settings': { contract: 1 } },
    terminalBlocks: interactive ? terminalBlocks : undefined,
    configure(app, owner) {
      if (interactive) {
        configureTerminal(ctx, app, owner);
      }

      app.onRequest('_grigdesk/settings/describe', parameters, () =>
        delegate(() => controller.describeWhenReady()));
      app.onRequest('_grigdesk/settings/mutate', parameters, async ({ params }) => {
        if (
          typeof params.ns !== 'string' || !Array.isArray(params.ops) ||
          !Number.isSafeInteger(params.expectedRevision)
        ) {
          throw new Error('Некорректный запрос private settings mutation');
        }

        return delegate(() => controller.mutate(params.ns, params.ops, params.expectedRevision));
      });
    },
  });
}

/**
 * Расширение интерактивной консоли адресует только сессии текущего ACP.
 * Ответы детей и команды используют штатные lifecycle и журнал Harness.
 */
function configureTerminal(ctx, app, owner) {
  const ready = askBeforeChanges ? installTerminalApprovals(ctx, owner) : undefined;

  for (const { name, description, inputSchema } of media) {
    const parameters = Object.fromEntries(Object.entries(inputSchema.properties).map(([field, spec]) =>
      [field, inputSchema.required.includes(field) ? { ...spec, required: true } : spec]));

    ctx.tools.register(defineTool({
      name, description, parameters, timeoutMs: 21 * 60_000,
      output: {
        schema: { type: 'string' },
        render: (_args, text) => [{ type: 'text', text }],
      },
      async execute(args, { agent, signal }) {
        const session = agent.session;

        if (owner.agent(session.id) !== agent || session.header.origin === 'subagent'
          || ctx.get('sandboxPolicy').resolve({ session }).mode !== 'workspace-write') {
          throw new Error('Генерация доступна только в основном чате с правом записи.');
        }

        const result = await owner.client().request('_grigdesk/terminal/media', {
          sessionId: session.id, name, args,
        }, { signal });

        if (!result?.ok || typeof result.path !== 'string') {
          throw new Error(result?.error || 'Медиа не получено.');
        }

        return result.path;
      },
    }));
  }

  // Ровно тот же агент, папка и реестр, что при разрешении /имя в tool-skill.
  // Команде выбора нужны только пользовательские метки, без инструкций и путей.
  app.onRequest('_grigdesk/terminal/skills', parameters, async ({ params, signal }) => {
    const agent = typeof params.sessionId === 'string' && owner.agent(params.sessionId);

    if (!agent) {
      throw RequestError.invalidParams();
    }

    const cwd = await ctx.get('workingDirectory').ensure(agent, signal);
    const { skills, complete } = await ctx.get('skills').snapshot({ cwd, scope: agent, signal });

    if (owner.agent(params.sessionId) !== agent) {
      throw RequestError.invalidParams();
    }

    return {
      skills: skills.filter(({ invocation }) => invocation.userInvocable)
        .map(({ name, description }) => ({ name, description: description.slice(0, 512) })),
      incomplete: !complete,
    };
  });

  /**
   * Root проверяется через ACP owner, а принадлежность ребёнка — реестром DSH.
   * Произвольно указанный идентификатор сессии не получает канал консоли.
   */
  function rootFor(agent) {
    if (!agent || owner.agent(agent.session.id) === agent) {
      return agent;
    }

    try {
      const root = ctx.get('subagents')?.rootOf(agent);

      return root && owner.agent(root.session.id) === root ? root : undefined;
    } catch {
      return undefined;
    }
  }

  ctx.on('user-questions/request', (request, next) => {
    const root = rootFor(request.agent);

    if (!root || !glm && root !== request.agent) {
      return next();
    }

    return owner.client().request('_grigdesk/terminal/question', {
      sessionId: root.session.id,
      questions: request.questions,
    }, { signal: request.signal });
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if ((event.type !== 'job/registered' && event.type !== 'job/settled')
      || event.data.kind !== 'bash' || owner.agent(session.id)?.session !== session) {
      return;
    }

    void owner.client().notify('_grigdesk/terminal/job', {
      sessionId: session.id,
      id: event.data.jobId,
      command: event.data.label,
      active: event.type === 'job/registered',
    }).catch(() => {});
  }, { global: true });

  if (!glm) {
    return;
  }

  const planTools = new Set([
    'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill',
    'get_goal', 'ask_user_question', 'exit_plan_mode',
  ]);

  /**
   * Один фильтр используется в схеме и registry. Состояние режима принадлежит
   * журналу DSH и сохраняется при продолжении терминальной сессии.
   */
  function terminalToolAllowed(tool, agent) {
    const plan = agent?.session.ownEvents().findLast((event) => event.type === 'plan/mode');

    if (plan?.data.active === true && !planTools.has(tool)) {
      return false;
    }

    return !tool.startsWith('schedule_') || Boolean(agent && owner.agent(agent.session.id) === agent);
  }

  ctx.provide('grigdeskGlmToolVisible', terminalToolAllowed);
  ctx.provide('grigdeskAllowChildQuestions', (agent) => rootFor(agent) !== undefined);
  ctx.provide('grigdeskScheduleSessionOnly', true);

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!terminalToolAllowed(exec.name, exec.agent)) {
      return { kind: 'deny', reason: 'Вызов выходит за права терминальной сессии.' };
    }

    if (['schedule_create', 'schedule_edit'].includes(exec.name)
      && (owner.agent(exec.agent?.session.id) !== exec.agent
        || exec.arguments?.target !== undefined && exec.arguments.target !== 'this_session')) {
      return { kind: 'deny', reason: 'Терминальное расписание запускается в открытой основной сессии.' };
    }
    if (['schedule_edit', 'schedule_view'].includes(exec.name)) {
      const task = await ctx.get('schedule')?.view({ id: exec.arguments?.id });

      if (task?.target?.kind !== 'session' || task.target.sessionId !== exec.agent.session.id) {
        return { kind: 'deny', reason: 'Расписание не принадлежит текущей сессии.' };
      }
    }

    return next();
  }, { global: true });

  app.onRequest('_grigdesk/terminal/ready', parameters, ({ params }) => {
    if (typeof params.sessionId !== 'string' || !owner.agent(params.sessionId)) {
      throw RequestError.invalidParams();
    }

    if (ready) {
      return { askBeforeChanges: ready(owner.agent(params.sessionId)) };
    }

    ctx.get('schedule')?.notifySessionAvailable();

    return {};
  });

  app.onRequest('_grigdesk/terminal/command', parameters, async ({ params, signal }) => {
    const agent = typeof params.sessionId === 'string' && owner.agent(params.sessionId);
    const commands = ctx.get('commands');

    if (!agent || !commands || typeof params.line !== 'string'
      || !/^\/(plan|goal)(?:\s|$)/u.test(params.line)) {
      throw RequestError.invalidParams();
    }

    return delegate(async () => {
      const execution = await commands.execute(agent, params.line, [], signal);

      return execution?.result ?? { kind: 'error', text: 'Команда недоступна в этой сессии.' };
    });
  });

  ctx.on('schedule/resolve-agent', (sessionId, next) => {
    const agent = owner.agent(sessionId);

    return agent ? Promise.resolve(agent) : next();
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const agent = ctx.get('agents')?.get(session.id);
    const root = rootFor(agent);

    if (!root || agent === root || session.header.origin !== 'subagent'
      || event.seq < session.inheritedEventCount || event.type !== 'turn/end') {
      return;
    }

    const events = session.ownEvents();
    const final = events.findLast((item) =>
      item.type === 'assistant/message' && item.data.turn === event.data.turn);
    const blocks = final?.data.message.content ?? [];
    const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('');
    const reason = event.data.reason;

    void owner.client().notify('_grigdesk/terminal/child', {
      sessionId: root.session.id,
      name: ctx.get('subagents')?.namesOf(agent).self ?? 'Субагент',
      text: reason.kind === 'error' ? reason.error.message : text,
      status: reason.kind,
    }).catch(() => {});
  }, { global: true });
}
