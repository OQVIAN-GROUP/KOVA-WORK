export function approvePlan(
  mode: 'accept_edits' | 'bypass',
  changeMode: (mode: 'accept_edits' | 'bypass') => void,
  send: (prompt: string, options: { permissionMode: 'accept_edits' | 'bypass' }) => void,
) {
  changeMode(mode);
  send('Execute the approved plan above step by step and verify the result.', { permissionMode: mode });
}
