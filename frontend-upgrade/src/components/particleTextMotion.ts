export function particleGather(elapsed: number, x: number, width: number) {
  const t = Math.max(0, Math.min(1, (elapsed - x / width * 420) / 1600));
  return { t, ease: 1 - Math.pow(1 - t, 3) };
}

export function particleFade(elapsed: number) {
  const t = Math.max(0, Math.min(1, (elapsed - 1300) / 720));
  return t * t * (3 - 2 * t);
}
