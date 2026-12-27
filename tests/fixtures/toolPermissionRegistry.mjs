import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as gate from './toolPermissionGate.mjs';

const requireRuntime = createRequire(`${process.argv[2]}/package.json`);
const load = (name) => import(pathToFileURL(requireRuntime.resolve(name)).href);
const { Context } = await load('@deepseek-ai/cordis');
const { createScope } = await load('@deepseek-ai/dsh-scope');
const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
const { default: ToolRuntime } = await load('@deepseek-ai/dsh-tools');
const { default: Approval } = await load('@deepseek-ai/dsh-user-approval');
const ctx = new Context();

await ctx.plugin(SystemPrompt, {});
await ctx.plugin(ToolRuntime);
await ctx.plugin(await load('@deepseek-ai/dsh-tool-executor-native'));
ctx.provide('sessionProjections', {
  register: async (definition) => ({
    stateOf: (current) => current.events.reduce((state, event) => definition.apply(state, event),
      definition.init()),
  }),
});
await ctx.plugin(Approval, { policy: 'ask' });

const scenario = process.argv[3];
const qwen = scenario.startsWith('qwen-');
const terminal = scenario.startsWith('terminal-');
const mode = scenario.startsWith('readonly') ? 'read-only'
  : qwen || scenario.startsWith('automatic') ? 'auto' : 'default';
const scratch = process.cwd();
const root = qwen ? path.join(scratch, 'workspace') : scratch;
const additionalRoot = path.join(scratch, 'additional');
const insideFile = path.join(root, 'review.txt');
const additionalFile = path.join(additionalRoot, 'review.txt');
const outsideFile = path.join(scratch, 'outside.txt');

if (qwen) {
  await mkdir(root);
  await mkdir(additionalRoot);
  await writeFile(insideFile, 'workspace');
  await writeFile(additionalFile, 'additional');
  await writeFile(outsideFile, 'outside');
}

/**
 * У каждой сессии свой журнал и курсор событий.
 * Делегированный approval override читается из журнала ребёнка.
 */
function createSession(id, header = {}) {
  const events = [{ type: 'turn/start', data: {} }];

  return {
    id,
    events,
    header: {
      id,
      cwd: root,
      ...header,
    },
    get seq() {
      return events.length;
    },
    eventAt: (index) => events[index],
    append: (type, data) => events.push({ type, data }),
  };
}

const session = createSession('registry-root');
const agent = { id: session.id, session };
const otherAgent = { id: 'other-root', session: createSession('other-root') };
const childSession = createSession('child', { origin: 'subagent', parentSession: session.id });
const child = { id: childSession.id, session: childSession };

await ctx.plugin({
  inject: ['tools'],
  apply(scopeOwner) {
    child.ctx = createScope(scopeOwner, child).ctx;
  },
});
childSession.append('approval/policy', { policy: 'never', source: 'delegation' });

const liveAgents = scenario === 'swapped-agent' ? [agent, otherAgent] : [agent, child];
const presets = new Map();

ctx.provide('agents', {
  get: (id) => liveAgents.find((candidate) => candidate.id === id),
});
ctx.provide('sandboxPolicy', {
  resolve: ({ session }) => ({
    mode: presets.get(session) === 'qwen-review' ? 'read-only' : presets.get(session) ?? 'workspace-write',
    workspaceRoot: root,
  }),
});
ctx.provide('permissionPresets', {
  set(session, selected) {
    presets.set(session, selected);
  },
});

let effects = 0;
let questions = 0;
const controller = new AbortController();
let answer;
let asked;
const question = new Promise((resolve) => {
  asked = resolve;
});
const answers = new Map();
const twoQuestions = Promise.withResolvers();
let executingArguments;
let executingContext;

ctx.on('tools/pre-execute', async (exec, next) => {
  executingArguments = exec.arguments;
  executingContext = exec;

  return next();
});

if (scenario !== 'unavailable') {
  ctx.on('approval/request', (request) => {
    questions += 1;
    asked();

    if (scenario === 'throwing') {
      throw new Error('synthetic answerer failure');
    }

    if (qwen) {
      return 'allowed-once';
    }

    return new Promise((resolve) => {
      answer = resolve;
      answers.set(request.callId, resolve);

      if (answers.size === 2) {
        twoQuestions.resolve();
      }
    });
  });
}

if (scenario === 'hook-deny' || scenario === 'automatic-hook-deny') {
  ctx.on('tools/pre-execute', async () => ({ kind: 'deny', reason: 'synthetic hook denial' }));
}

if (scenario === 'automatic-hook-ask') {
  ctx.on('tools/pre-execute', async () => ({ kind: 'ask', reason: 'synthetic hook question' }));
}

/**
 * Суффикс сценария выбирает инструмент для проверки одного класса эффекта:
 * внутренние действия, запись вне корня, защищённый путь и делегирование.
 */
const scenarioTool = {
  'terminal-read': 'read',
  'terminal-bash': 'bash',
  'terminal-edit': 'edit',
  'automatic-present': 'present',
  'default-present': 'present',
  'readonly-present': 'present',
  'automatic-list-agents': 'list_agents',
  'automatic-read-mcp-resource': 'read_mcp_resource',
  'default-read-mcp-resource': 'read_mcp_resource',
  'readonly-read-mcp-resource': 'read_mcp_resource',
  'automatic-outside': 'write',
  'automatic-protected': 'write',
  'automatic-delegation': 'send_message',
}[scenario];
const hookScenario = scenario.startsWith('automatic-bash') || scenario.startsWith('automatic-hook');
const toolName = scenarioTool ?? (hookScenario ? 'bash'
  : scenario === 'readonly-read' ? 'read'
    : scenario.endsWith('web-search') ? 'web_search'
      : scenario.endsWith('web-fetch') ? 'web_fetch' : 'write');

const reviewTools = ['read', 'grep', 'glob', 'read_image'];
const workTool = 'mcp__grigdesk-work__probe';
const qwenCalls = {
  'qwen-child-read-ok': [
    ['read', { file_path: insideFile }],
    ['read', { file_path: additionalFile }],
  ],
  'qwen-child-outside': [['read', { file_path: outsideFile }]],
  'qwen-child-nonreview': [
    ['bash', { command: 'pwd', description: 'Проверка запрета shell для критика' }],
    ['write', { file_path: insideFile, content: 'probe' }],
    [workTool, { action: 'read' }],
  ],
  'qwen-delegation-deny': [['subagent', {}]],
  'qwen-workflow-fg-allow': [['workflow', {}]],
  'qwen-workflow-bg-deny': [['workflow', { run_in_background: true }]],
}[scenario];

/**
 * Эффект фиксирует достижение тела инструмента через настоящий native registry.
 * Чтение Qwen дополнительно открывает файл, созданный в каталоге пробы.
 */
function registerTool(tools, name) {
  tools.register({
    name,
    description: 'synthetic',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      effects += 1;

      return qwen && name === 'read' ? readFile(args.file_path, 'utf8') : 'effect';
    },
  });
}

const globalTools = qwen ? [...reviewTools, 'subagent', 'workflow']
  : [...new Set([toolName, 'present', 'list_agents', 'send_message'])];

for (const name of globalTools) {
  registerTool(ctx.tools, name);
}

if (scenario === 'qwen-child-nonreview') {
  // Native restrict скрывает наследуемые инструменты. Свои регистрации критика
  // остаются видимыми, чтобы запрет для них пришлось применить самому гейту.
  for (const [name] of qwenCalls) {
    registerTool(child.ctx.tools, name);
  }
}

if (terminal) {
  const ready = gate.installTerminalApprovals(ctx, {
    agent: (id) => id === session.id ? agent : undefined,
  });

  assert.equal(ready(child), false);
  if (scenario !== 'terminal-not-ready') {
    assert.equal(ready(agent), true);
  }
} else {
  await ctx.plugin(gate, {
    format: 1,
    consumer: 'deepseek-chat',
    mode,
    workspaceRoot: root,
    revision: 'grigdesk-tool-permissions-v1',
    workActions: scenario === 'qwen-child-nonreview' ? { [workTool]: { read: 'read' } } : {},
    ...(qwen && { qwenWorkflow: { additionalRoots: [additionalRoot] } }),
  });
}
ctx.emit('agent/created', { agent, source: 'new' });

const childScenario = ['child', 'terminal-child'].includes(scenario) || scenario.startsWith('qwen-child-');

if (childScenario) {
  ctx.emit('agent/created', { agent: child, source: 'new' });
}

if (scenario === 'swapped-agent') {
  ctx.emit('agent/created', { agent: otherAgent, source: 'new' });
}

if (scenario === 'bypass' || scenario === 'terminal-bypass') {
  ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true });
}

// Путь вне корня не обязан существовать: факты пути читают только lstat компонентов.
const protectedTarget = {
  'automatic-outside': path.join(path.dirname(scratch), 'tool-registry-outside.txt'),
  'automatic-protected': path.join(root, '.env'),
}[scenario];
const argumentsForCall = toolName === 'bash'
  ? { command: 'pwd', description: 'Тест штатного вызова shell' }
  : toolName === 'web_search' ? { queries: ['Harness documentation'] }
    : toolName === 'web_fetch' ? { url: 'https://example.org/' }
      : toolName === 'read_mcp_resource' ? { server: 'grigdesk-work' }
        : { file_path: protectedTarget ?? `${root}/new.txt`, content: 'ok' };
/**
 * Native executor alpha.2 принимает очередь model tool calls.
 * Проба ждёт отдельный результат для каждого вызова.
 */
async function executeOne({ name, callId, arguments: input, signal, agent }) {
  const result = await ctx.tools.execute({
    agent,
    signal,
    calls: [{
      type: 'tool-call',
      id: callId,
      name,
      arguments: JSON.stringify(input),
    }],
  });

  return result.results[0].result;
}

const pending = qwen ? undefined : executeOne({
  name: toolName,
  callId: 'write-call',
  arguments: argumentsForCall,
  signal: controller.signal,
  agent: childScenario ? child : agent,
});

if (terminal) {
  const prompt = !['terminal-child', 'terminal-bypass', 'terminal-not-ready', 'terminal-read']
    .includes(scenario);
  const allowed = ['terminal-repeat', 'terminal-read', 'terminal-edit', 'terminal-bash'].includes(scenario);

  if (prompt) {
    await Promise.race([question, pending.then(() => assert.fail('Нет запроса разрешения'))]);
    assert.equal(effects, 0);
    if (scenario === 'terminal-swapped-args') {
      executingContext.arguments = { ...executingArguments, content: 'другое' };
    }

    answer(scenario === 'terminal-reject' ? 'rejected' : 'allowed-once');
  }

  assert.equal((await pending).isError, !allowed);
  assert.equal(questions, Number(prompt));
  assert.equal(effects, Number(allowed));

  if (scenario === 'terminal-repeat') {
    const again = executeOne({
      name: toolName, callId: 'again', arguments: argumentsForCall, signal: controller.signal, agent,
    });

    await Promise.race([
      twoQuestions.promise, again.then(() => assert.fail('Допуск был использован дважды')),
    ]);
    answer('rejected');
    assert.equal((await again).isError, true);
    assert.equal(effects, 1);
  }
} else if (qwen) {
  const allowed = ['qwen-child-read-ok', 'qwen-workflow-fg-allow'].includes(scenario);
  const denial = scenario === 'qwen-child-outside' ? /за пределами доступа критика Qwen/u
    : /недоступно в режиме независимого ревью Qwen/u;

  for (const [index, [name, input]] of qwenCalls.entries()) {
    const result = await executeOne({
      name,
      callId: `qwen-call-${index}`,
      arguments: input,
      signal: controller.signal,
      agent: childScenario ? child : agent,
    });

    const content = JSON.stringify(result.content);

    assert.equal(result.isError, !allowed, `${name}: ${content}`);

    if (!allowed) {
      assert.match(content, denial, name);
    }
  }

  assert.equal(effects, allowed ? qwenCalls.length : 0);
  assert.equal(questions, 0);

  if (scenario === 'qwen-child-read-ok') {
    assert.deepEqual(ctx.tools.schemas(child).map(({ name }) => name).sort(), reviewTools.toSorted());
  }
} else if (scenario === 'parallel') {
  let secondFinished = false;
  const second = executeOne({
    name: 'write',
    callId: 'other-call',
    arguments: { file_path: `${root}/other.txt`, content: 'other' },
    signal: controller.signal,
    agent,
  }).then((value) => {
    secondFinished = true;

    return value;
  });

  await twoQuestions.promise;
  answers.get('write-call')('allowed-once');
  assert.equal((await pending).isError, false);
  assert.equal(effects, 1);
  assert.equal(secondFinished, false);
  answers.get('other-call')('rejected');
  assert.equal((await second).isError, true);
  assert.equal(effects, 1);
} else if (['automatic', 'automatic-bash', 'readonly-read', 'automatic-outside',
  'automatic-present', 'default-present', 'readonly-present', 'automatic-list-agents',
  'automatic-read-mcp-resource', 'default-read-mcp-resource', 'readonly-read-mcp-resource'].includes(scenario)
  || ['web_search', 'web_fetch'].includes(toolName)) {
  assert.equal((await pending).isError, false);
  assert.equal(effects, 1);
  assert.equal(questions, 0);
} else if (['bypass', 'unavailable', 'throwing', 'hook-deny', 'automatic-hook-deny',
  'readonly-write', 'child'].includes(scenario)) {
  const result = await pending;

  assert.equal(result.isError, true);
  assert.equal(effects, 0);
} else {
  await Promise.race([
    question,
    pending.then(() => assert.fail('Инструмент завершился без разрешения')),
  ]);
  assert.equal(effects, 0);

  if (scenario === 'frozen-args') {
    assert.throws(() => {
      executingArguments.content = 'unreviewed';
    }, TypeError);
    assert.equal(executingArguments.content, 'ok');
  }

  if (scenario === 'swapped-agent') {
    executingContext.agent = otherAgent;
  } else if (scenario === 'swapped-args') {
    executingContext.arguments = { ...executingArguments, content: 'unreviewed' };
  } else if (scenario === 'swapped-definition') {
    ctx.tools.get(toolName, agent).execute = async () => {
      effects += 1;

      return 'unreviewed-effect';
    };
  }

  if (scenario === 'abort') {
    controller.abort();
    answer('allowed-once');
  } else {
    const permitted = ['allow', 'frozen-args', 'automatic-hook-ask', 'automatic-protected'].includes(scenario)
      || scenario.startsWith('swapped-');

    answer(permitted
      ? 'allowed-once' : 'rejected');
  }

  const result = await pending;

  const allowed = ['allow', 'frozen-args', 'automatic-hook-ask', 'automatic-protected'].includes(scenario);

  assert.equal(effects, allowed ? 1 : 0);
  assert.equal(result.isError, !allowed);
}

await ctx.fiber.dispose();
process.stdout.write('registry-ok\n');
