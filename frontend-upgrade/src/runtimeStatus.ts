export function runtimeAttachCommand(sessionId: string): string {
  return /^[a-zA-Z0-9]/.test(sessionId) && !/[^a-zA-Z0-9_-]/.test(sessionId) ? 'kova attach ' + sessionId : '';
}
