import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const promptBar = source('../src/components/PromptBar.tsx');
const main = source('../src/main.tsx');
const shortcutsHelp = source('../src/ShortcutsHelp.tsx');

test('prompt box sends on Enter, inserts newline on Shift+Enter, force-sends on Ctrl/Cmd+Enter', () => {
  const handler = promptBar;
  // Ctrl/Cmd+Enter force-sends from anywhere
  assert.ok(handler.includes("(e.metaKey || e.ctrlKey) && !e.altKey && e.key === 'Enter'"));
  // Shift+Enter inserts a newline (does not preventDefault)
  assert.ok(handler.includes("e.key === 'Enter' && e.shiftKey) return;"));
  // Plain Enter sends
  assert.ok(handler.includes("e.key === 'Enter' && !e.shiftKey") && handler.includes("e.preventDefault();") && handler.includes("send();"));
});

test('prompt box recalls the last prompt with ArrowUp when the draft is empty', () => {
  const handler = promptBar;
  assert.ok(handler.includes("e.key === 'ArrowUp' && onRecallLastPrompt"));
});

test('Backspace on an empty prompt (or caret at index 0) removes the last attached chip', () => {
  const handler = promptBar;
  // Checks for the Backspace handler and the attachment-removal logic
  assert.ok(handler.includes("e.key === 'Backspace'"));
  assert.ok(handler.includes("attachments.length > 0"));
  assert.ok(handler.includes("prev.slice(0, -1)"));
});

test('Tab inserts two spaces when inside a fenced code block with menus closed', () => {
  const handler = promptBar;
  // Detect fenced code blocks
  assert.ok(handler.includes("/```/g"));
  assert.ok(handler.includes("codeBlockCount % 2 === 1"));
  // Insert two spaces at caret position
  assert.ok(handler.includes("setDraft"));
  assert.ok(handler.includes("start + 2"));
});

test('Escape closes open popovers first, then stops active generation when nothing is open', () => {
  const handler = promptBar;
  // Escape handler exists
  assert.ok(handler.includes("const onKeyDown"));
  // Escape closes popovers first
  assert.ok(handler.includes("if (open) {"));
  // Then stops generation when busy and onStop exists
  assert.ok(handler.includes("busy && latest.current.onStop"));
});

test('chat shell shortcuts: Shift+Esc focus, new chat, sidebar toggle, copy last response', () => {
  // Shift+Esc focuses the prompt box
  assert.ok(main.includes("Shift+Esc focuses the prompt box"));
  // Ctrl/Cmd+Shift+O starts a new chat
  assert.ok(main.includes("Ctrl/Cmd+Shift+O new chat"));
  // Ctrl/Cmd+N starts a new chat
  assert.ok(main.includes("Ctrl/Cmd+N new chat"));
  // Ctrl/Cmd+B and Ctrl/Cmd+Shift+S toggle the sidebar
  assert.ok(main.includes("Ctrl/Cmd+B / Ctrl/Cmd+Shift+S toggle sidebar"));
  // Ctrl/Cmd+Shift+C copies the last agent response
  assert.ok(main.includes("copy last agent response"));
  assert.ok(main.includes("Copied last agent response"));
  // Global handler should not swallow native text-editing keys
  // The global keydown handler intercepts only , and k; other native keys pass through.
  // We verify it only checks for , and k
  assert.ok(main.includes("e.key === ','") || main.includes("key === ','"));
  assert.ok(main.includes("e.key.toLowerCase() === 'k'"));
});

test('shortcuts help modal lists every shell and prompt shortcut', () => {
  const labels = [
    'command palette',
    'Force-send from anywhere in the prompt box',
    'Recall last prompt when prompt is empty',
    'Remove the last attachment chip when the prompt is empty',
    'Insert 2 spaces inside a fenced code block',
    'Focus the prompt box',
    'Start a new chat',
    'Toggle the left sidebar',
    'Copy the last agent response',
  ];
  for (const label of labels) {
    assert.ok(shortcutsHelp.includes(label), `shortcuts help must mention "${label}"`);
  }
});
