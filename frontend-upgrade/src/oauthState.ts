export type LoginState = 'idle' | 'pending' | 'completed' | 'failed';

export function loginTransition(state: LoginState, event: string): LoginState {
  if (event === 'start') return 'pending';
  if (event === 'cancel') return 'idle';
  if (state !== 'pending') return state;
  return event === 'pending' || event === 'completed' ? event : 'failed';
}
