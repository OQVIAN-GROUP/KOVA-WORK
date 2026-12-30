export function frameProfile(frameMs: number) {
  if (frameMs > 25) return 'Efficiency';
  return frameMs <= 18 ? 'Quality' : 'Balanced';
}
