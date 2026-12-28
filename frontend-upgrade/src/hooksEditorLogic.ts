/** Pure helpers for Lifecycle Hooks editor (`~/.kova/hooks.json` & `.kova/hooks.json`, #407). */

export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'SessionStart', 'Stop'] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

export interface HookEntry {
  event: HookEventName;
  matcher?: string;
  command: string;
  enabled?: boolean;
}

export interface HooksValidationResult {
  ok: boolean;
  error?: string;
  hooks: HookEntry[];
}

export function validateHooksJson(raw: string): HooksValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`, hooks: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Hooks config must be a JSON object with a "hooks" array.', hooks: [] };
  }
  const hooksRaw = (parsed as Record<string, unknown>).hooks;
  if (!Array.isArray(hooksRaw)) {
    return { ok: false, error: 'Missing "hooks" array in config.', hooks: [] };
  }
  const hooks: HookEntry[] = [];
  for (let i = 0; i < hooksRaw.length; i += 1) {
    const entry = hooksRaw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `Hook #${i + 1} must be an object.`, hooks: [] };
    }
    const obj = entry as Record<string, unknown>;
    const event = typeof obj.event === 'string' ? obj.event : '';
    if (!HOOK_EVENTS.includes(event as HookEventName)) {
      return { ok: false, error: `Hook #${i + 1} has invalid event "${event}".`, hooks: [] };
    }
    const command = typeof obj.command === 'string' ? obj.command.trim() : '';
    if (!command) {
      return { ok: false, error: `Hook #${i + 1} must have a non-empty command.`, hooks: [] };
    }
    hooks.push({
      event: event as HookEventName,
      matcher: typeof obj.matcher === 'string' && obj.matcher.trim() ? obj.matcher.trim() : undefined,
      command,
      enabled: obj.enabled === undefined ? true : Boolean(obj.enabled),
    });
  }
  return { ok: true, hooks };
}

export function serializeHooksConfig(hooks: readonly HookEntry[]): string {
  return JSON.stringify({ hooks }, null, 2);
}
