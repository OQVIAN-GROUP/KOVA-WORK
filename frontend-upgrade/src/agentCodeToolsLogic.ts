export function subagentPrompts(text: string): string[] {
  return text.split('\n').map(prompt => prompt.trim()).filter(Boolean);
}
