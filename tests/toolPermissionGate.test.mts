import assert from 'node:assert/strict';
import test from 'node:test';

import { runToolPermissionRegistry } from './helpers/deepseekToolRegistry.mts';

for (const scenario of [
  'terminal-repeat', 'terminal-reject', 'terminal-child', 'terminal-bypass',
  'terminal-swapped-args', 'terminal-not-ready', 'terminal-read', 'terminal-bash', 'terminal-edit',
  'allow', 'reject', 'abort', 'bypass', 'parallel', 'unavailable', 'throwing', 'hook-deny',
  'automatic', 'automatic-bash', 'automatic-hook-ask', 'automatic-hook-deny',
  'automatic-web-search', 'automatic-web-fetch', 'default-web-search', 'default-web-fetch',
  'readonly-web-search', 'readonly-web-fetch',
  'readonly-read', 'readonly-write', 'child', 'frozen-args',
  'swapped-agent', 'swapped-args', 'swapped-definition',
  'automatic-outside', 'automatic-protected', 'automatic-delegation',
  'automatic-present', 'default-present', 'readonly-present', 'automatic-list-agents',
  'automatic-read-mcp-resource', 'default-read-mcp-resource', 'readonly-read-mcp-resource',
  'qwen-child-read-ok', 'qwen-child-outside', 'qwen-child-nonreview',
  'qwen-delegation-deny', 'qwen-workflow-fg-allow', 'qwen-workflow-bg-deny',
]) {
  test(`native registry: ${scenario} сохраняет решение до эффекта`, { timeout: 900_000 }, async () => {
    assert.equal(await runToolPermissionRegistry(scenario), 'registry-ok\n');
  });
}
