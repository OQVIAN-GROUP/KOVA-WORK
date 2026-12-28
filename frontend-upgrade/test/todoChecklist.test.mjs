import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const kovaSource = readFileSync(join(root, 'src/KovaWorkRun.tsx'), 'utf8');
const sessionTurnsSource = readFileSync(join(root, 'src/sessionTurns.ts'), 'utf8');
const cssSource = readFileSync(join(root, 'src/kova-prompt.css'), 'utf8');
const rustSource = readFileSync(join(root, '..', 'src-tauri/src/agent_engine.rs'), 'utf8');

test('KovaWorkRun declares the todo item payload and reads it from the latest todo_write call', () => {
  assert.match(
    kovaSource,
    /type TodoItem = \{ id: string; content: string; status: 'pending' \| 'in_progress' \| 'completed' \};/,
  );
  assert.match(kovaSource, /todos\?: TodoItem\[\]/);
  assert.match(kovaSource, /function findLatestTodoList\(turns: MessageTurn\[\]\): TodoItem\[\] \| null/);
  assert.match(kovaSource, /tc\.name === 'todo_write'/);
  assert.match(kovaSource, /return tc\.todos;/);
});

test('KovaWorkRun renders a collapsible checklist card with progress count and status icons', () => {
  assert.match(kovaSource, /className="kova-todo-card"/);
  assert.match(kovaSource, /aria-expanded=\{expandedTodoList\}/);
  assert.match(kovaSource, /Todo checklist \(/);
  assert.match(kovaSource, /\{todoDoneCount\}\/\{todoList\.length\} done\)/);
  assert.match(kovaSource, /item\.status === 'completed' \? 'check-circle' : item\.status === 'in_progress' \? 'activity' : 'list'/);
  assert.match(kovaSource, /className={`kova-todo-item kova-todo-item--\$\{item\.status\}`}/);
  assert.match(kovaSource, /setExpandedTodoList\(prev => !prev\)/);
});

test('todo checklist card styles exist for dark and light themes via shared tokens', () => {
  assert.match(cssSource, /\.kova-todo-card \{/);
  assert.match(cssSource, /\.kova-todo-list \{/);
  assert.match(cssSource, /\.kova-todo-item \{/);
  // Uses theme-aware design tokens rather than fixed light-only colors
  assert.match(cssSource, /\.kova-todo-list \{[^}]*background: var\(--soft\);/);
  assert.match(cssSource, /\.kova-todo-list \{[^}]*border: 1px solid var\(--line\);/);
});

test('sessionTurns preserves todo payloads across saved session turns', () => {
  assert.match(sessionTurnsSource, /todos\?: \{ id: string; content: string; status: 'pending' \| 'in_progress' \| 'completed' \}\[\]/);
  assert.match(sessionTurnsSource, /const todos = t\.todos && Array\.isArray\(t\.todos\)/);
  assert.match(sessionTurnsSource, /\.\.\.\(todos && typeof todos === 'object' && Array\.isArray\(todos\) \? \{ todos \} : \{\}\)/);
});

test('rust ToolOutcome carries todo payloads for todo_write calls', () => {
  assert.match(rustSource, /pub todos: Option<Vec<TodoItem>>,/);
  assert.match(rustSource, /fn tool_call_todos\(call: &ToolCall\) -> Option<Vec<TodoItem>>/);
  assert.match(rustSource, /if call\.name != "todo_write" \{\s*return None;\s*\}/);
  assert.match(rustSource, /todos: tool_call_todos\(call\),/);
});
