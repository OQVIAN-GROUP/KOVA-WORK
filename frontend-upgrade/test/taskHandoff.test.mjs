import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const aiTeamSource = readFileSync(join(root, 'src/screens/AiTeamBackend.tsx'), 'utf8');
const taskAgentEntrySource = readFileSync(join(root, 'src/screens/TaskAgentEntry.tsx'), 'utf8');
const workspaceTasksCss = readFileSync(join(root, 'src/screens/workspace-tasks.css'), 'utf8');

test('AiTeamBackend guards the task handoff against workspace mismatch without stale data', () => {
  // Requests from a different workspace surface a notice instead of being silently dropped
  assert.match(
    aiTeamSource,
    /if \(taskAgentRequest\.workspace !== workspace\) \{/,
  );
  assert.match(
    aiTeamSource,
    /Task agent request is for workspace "\$\{taskAgentRequest\.workspace\}", but current workspace is "\$\{workspace\}"\./,
  );
  assert.match(
    aiTeamSource,
    /if \(taskAgentRequest\.workspaceId !== workspaceId\) \{/,
  );
  assert.match(
    aiTeamSource,
    /Task agent request workspaceId "\$\{taskAgentRequest\.workspaceId\}" does not match current workspaceId "\$\{workspaceId\}"\./,
  );
  // Both mismatch paths hand the request back so it cannot leak into another workspace
  assert.match(
    aiTeamSource,
    /onTaskAgentRequestHandled\(\);\s*return;/,
  );
});

test('AiTeamBackend resolves the target agent and keeps the draft in the correct workspace history', () => {
  // The target agent is found among workspace-scoped agents
  assert.match(
    aiTeamSource,
    /const target = findTaskAgent\(scopedAgents, taskAgentRequest\);/,
  );
  // Draft is delivered to the matching agent's session history only
  assert.match(
    aiTeamSource,
    /setHistoryDraft\(\{ agentId: target\.id, request: taskAgentRequest \}\);/,
  );
  assert.match(
    aiTeamSource,
    /taskDraft=\{historyDraft\?\.agentId === selected\.id \? historyDraft\.request : undefined\}/,
  );
  // Ambiguous or missing agents are reported instead of guessed
  assert.match(
    aiTeamSource,
    /No unique agent named "\$\{taskAgentRequest\.name\}" is available in this workspace\./,
  );
});

test('TaskAgentEntry clearly labels the draft-only handoff behavior', () => {
  assert.match(
    taskAgentEntrySource,
    /Draft only — the note is placed in the agent's session history\. No run is started\./,
  );
  assert.match(
    taskAgentEntrySource,
    /draft: `Task: \$\{task\.title\} — \$\{draft\.trim\(\)\}`/,
  );
  assert.match(workspaceTasksCss, /\.astra-task-agent-note \{/);
});
