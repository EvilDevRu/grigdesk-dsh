/**
 * Решение по одному вызову не исполняет инструмент и не читает файловую систему.
 * Проверенные факты о путях и служебных операциях поставляет владелец запуска.
 *
 * Инструмент относится к одному из классов эффекта:
 * - внутренние меняют только состояние своей сессии, её ленту и собственное дерево
 *   агентов и заданий; сюда же относятся каталог и содержимое ресурсов уже подключённых
 *   MCP-серверов — контракт ресурсов допускает только чтение, без записи и эффектов.
 *   Доступны без вопроса в любом режиме;
 * - bash, write и edit замкнуты штатной песочницей Harness: в auto её решение
 *   окончательно, человек нужен лишь для защищённого пути и явного расширения доступа;
 * - рабочие MCP решает action-матрица, остальные вызовы решает человек, а read-only
 *   их запрещает.
 * @param {{mode: string, name: string, args: Record<string, unknown>, trusted: boolean,
 * pathFacts?: {inside: boolean, sensitive: boolean, uncertain: boolean},
 * workActions?: Record<string, Record<string, string>>}} input
 */
export function decideToolPermission({ mode, name, args, pathFacts = undefined, trusted, workActions = {} }) {
  if (!['default', 'auto', 'read-only'].includes(mode)) {
    return { kind: 'deny', reason: 'Неизвестный режим разрешений' };
  }

  const readonly = mode === 'read-only';

  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { kind: 'deny', reason: 'Некорректные аргументы инструмента' };
  }

  if (trusted && Object.hasOwn(workActions, name)) {
    const action = workActions[name]?.[args.action];

    if (action === 'read' || (action === 'broker' && !readonly)) {
      return { kind: 'allow' };
    }

    return { kind: 'deny', reason: 'Рабочая операция недоступна в этом режиме' };
  }

  if (trusted && INTERNAL_TOOLS.has(name)) {
    return { kind: 'allow' };
  }

  if (readonly) {
    return { kind: 'deny', reason: 'Режим «Только чтение» запрещает это действие' };
  }

  if (trusted && MUTATING_TOOLS.has(name)
    && (Object.hasOwn(args, 'sandbox_permissions') || Object.hasOwn(args, 'justification'))) {
    if (args.sandbox_permissions !== 'danger-full-access'
      || typeof args.justification !== 'string' || !args.justification.trim()) {
      return { kind: 'deny', reason: 'Некорректный запрос расширения песочницы' };
    }

    return { kind: 'native', reason: 'Расширение песочницы подтверждает человек' };
  }

  if (trusted && mode === 'auto' && MUTATING_TOOLS.has(name)) {
    // Штатный вызов передаётся workspace-write sandbox: она одна знает все выданные
    // корни записи, а путь вне них возвращает инструмент с подсказкой расширения.
    // Вопрос gate об этом пути был бы бесполезен — разрешение человека песочницу не расширяет.
    // Защищённый или неоднозначный путь файла по-прежнему решает человек.
    if (name !== 'bash' && (pathFacts?.sensitive !== false || pathFacts?.uncertain !== false)) {
      return {
        kind: 'ask',
        reason: 'Изменение защищённого или непроверяемого пути требует разрешения пользователя',
      };
    }

    return { kind: 'native' };
  }

  return { kind: 'ask', reason: 'Действие требует разрешения пользователя' };
}

// Внутренние инструменты не меняют ничего вне сессии: чтение и поиск, планирование,
// вопросы человеку, объявление результатов, собственное дерево агентов и фоновые задания.
// Ресурсные инструменты MCP читают каталог и содержимое ресурсов уже подключённых
// серверов; контракт ресурсов допускает только чтение, поэтому вопрос об них был бы
// бесполезен. Эффектные вызовы инструментов сервера остаются за матрицей и человеком.
const INTERNAL_TOOLS = new Set([
  'read', 'grep', 'glob', 'read_image', 'skill', 'todo_write',
  'web_search', 'web_fetch',
  'get_goal', 'create_goal', 'update_goal', 'ask_user_question', 'exit_plan_mode',
  'present',
  'list_subagent_models', 'list_agents', 'wait_agent',
  'job_list', 'job_output', 'job_kill',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
]);
const MUTATING_TOOLS = new Set(['bash', 'write', 'edit']);

/**
 * В GLM набор остальных инструментов определяет его собственная политика.
 * Для записи и shell используем общую проверку пары sandbox_permissions и justification.
 */
export function glmChangePermission(name, args) {
  if (!MUTATING_TOOLS.has(name)) {
    return undefined;
  }

  return decideToolPermission({ mode: 'default', name, args, trusted: true });
}
